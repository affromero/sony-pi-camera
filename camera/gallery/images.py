"""Everything that has to open a photo with Pillow."""

from __future__ import annotations

import io
import os
from typing import TYPE_CHECKING

from PIL import Image, ImageOps
from PIL.MpoImagePlugin import MpoImageFile

if TYPE_CHECKING:
    from pathlib import Path

    from camera.gallery.names import Viewport

EXIF_IFD = 34665
# Make, model and timestamp.
KEPT_TAGS = (271, 272, 306)
KEPT_EXPOSURE_TAGS = (33434, 33437, 34855, 36867, 36868, 37386, 42036)
MP_ENTRY_TAG = 0xB002
THUMBNAIL_SIZE = (256, 256)
# JPEG segments start with a marker and their length, two bytes each.
SEGMENT_HEADER_SIZE = 4
MARKER_PREFIX = 0xFF
APP2 = 0xE2
IMAGE_DATA = (0xDA, 0xD9)
MP_INDEX = b"MPF\x00"


def save_framed_jpeg(source: Path, target: Path, state: Viewport) -> None:
    """Save the framed area of ``source`` at its native pixel size.

    Args:
        source: Full-frame JPEG from the camera.
        target: Path of the cropped JPEG.
        state: Magnification and center of the area to keep.

    Raises:
        ValueError: If ``source`` is not a JPEG.
    """
    with Image.open(source) as image:
        # Sony may package the main JPEG and a secondary image as an MPO.
        if image.format not in ("JPEG", "MPO"):
            msg = "The camera did not deliver a JPEG."
            raise ValueError(msg)
        width, height = image.size
        w = max(1, round(width / state["ratio"]))
        h = max(1, round(height / state["ratio"]))
        x = max(0, min(width - w, round(state["x"] * width - w / 2)))
        y = max(0, min(height - h, round(state["y"] * height - h / 2)))
        # Sony's USB coordinates follow the sensor. Apply EXIF rotation
        # after cropping to avoid rotating a full-size image in memory.
        cropped = image.crop((x, y, x + w, y + h))
        framed = ImageOps.exif_transpose(cropped)
        exif = image.getexif()
        output_exif = Image.Exif()
        for tag in KEPT_TAGS:
            if tag in exif:
                output_exif[tag] = exif[tag]
        exposure = exif.get_ifd(EXIF_IFD)
        if exposure:
            output_exif[EXIF_IFD] = {
                tag: exposure[tag]
                for tag in KEPT_EXPOSURE_TAGS
                if tag in exposure
            }
        framed.save(
            target,
            "JPEG",
            quality=96,
            subsampling=0,
            exif=output_exif,
            icc_profile=image.info.get("icc_profile"),
        )


def thumbnail_jpeg(source: Path) -> bytes:
    """Return a small upright JPEG of ``source``."""
    with Image.open(source) as image:
        image.draft("RGB", THUMBNAIL_SIZE)
        image.thumbnail(THUMBNAIL_SIZE)
        encoded = io.BytesIO()
        ImageOps.exif_transpose(image).convert("RGB").save(encoded, "JPEG")
    return encoded.getvalue()


def jpeg_display_ranges(file: io.BufferedReader) -> list[tuple[int, int]]:
    """Return the byte ranges that make up the main image of a JPEG.

    Args:
        file: Open photo. Sony may package several images in one file.

    Raises:
        ValueError: If the main image cannot be told apart from the others.
    """
    size = os.fstat(file.fileno()).st_size
    with Image.open(file) as image:
        if not isinstance(image, MpoImageFile):
            return [(0, size)]
        if image.mpinfo is None:
            msg = "The camera's multi-picture JPEG has no frame index."
            raise ValueError(msg)
        frame_end = image.mpinfo[MP_ENTRY_TAG][0]["Size"]
    # Remove the MP Index segment while preserving the first frame's JPEG data.
    file.seek(2)
    while file.tell() < min(frame_end, size):
        start = file.tell()
        header = file.read(SEGMENT_HEADER_SIZE)
        if (
            len(header) != SEGMENT_HEADER_SIZE
            or header[0] != MARKER_PREFIX
            or header[1] in IMAGE_DATA
        ):
            break
        end = start + 2 + int.from_bytes(header[2:], "big")
        if not start + SEGMENT_HEADER_SIZE <= end < frame_end <= size:
            break
        if (
            header[1] == APP2
            and end >= start + SEGMENT_HEADER_SIZE + len(MP_INDEX)
            and file.read(len(MP_INDEX)) == MP_INDEX
        ):
            file.seek(frame_end - 2)
            if file.read(2) == b"\xff\xd9":
                return [(0, start), (end, frame_end - end)]
            break
        file.seek(end)
    msg = "The camera's multi-picture JPEG could not be displayed."
    raise ValueError(msg)
