"""Fill the gallery folder from an exact copy of the Pi's photo folder.

Magnified photos are cropped here, so the Pi never has to decode them. Every
other photo is a hard link to the copy and takes no extra space. A photo that
is gone from the copy is removed from the gallery.
"""

from __future__ import annotations

import argparse
import fcntl
import os
import shutil
import sys
from collections.abc import Generator, Sequence
from contextlib import contextmanager
from pathlib import Path

from pydantic import ConfigDict
from pydantic.dataclasses import dataclass

from camera.gallery.images import save_framed_jpeg
from camera.gallery.names import framing_of
from camera.timelapse import PhotoRecord, scan_photos

STAGING_NAME = ".gallery-staging"


@dataclass(frozen=True, config=ConfigDict(extra="forbid"))
class GallerySyncReport:
    """Outcome returned by :func:`sync_gallery`.

    Attributes:
        added: Photos that are new in the gallery or have changed.
        removed: Photos removed because the Pi no longer has them.
        failed: Magnified photos that could not be cropped and are missing.
    """

    added: int
    removed: int
    failed: int


def sync_gallery(incoming: Path, photos: Path) -> GallerySyncReport:
    """Make ``photos`` show exactly what ``incoming`` holds.

    Args:
        incoming: Exact copy of the Pi's photo folder.
        photos: Gallery folder on the same volume.

    Raises:
        NotADirectoryError: If ``incoming`` does not exist. An empty folder
            is valid and empties the gallery.
    """
    if not incoming.is_dir():
        msg = f"The copy of the Pi's photos is missing: {incoming}"
        raise NotADirectoryError(msg)
    photos.mkdir(parents=True, exist_ok=True)
    with _only_run(photos):
        shown = _photos_by_name(photos)
        held = _photos_by_name(incoming)
        # Deleted photos go first. Nothing below can keep them in the gallery.
        gone = shown.keys() - held.keys()
        for name in gone:
            (photos / name).unlink(missing_ok=True)
        new = [
            source
            for name, source in held.items()
            if name not in shown or not _is_current(source, shown[name])
        ]
        failed = _add_photos(new, photos)
    return GallerySyncReport(
        added=len(new) - failed, removed=len(gone), failed=failed
    )


@contextmanager
def _only_run(photos: Path) -> Generator[None, None, None]:
    """Wait for other runs, so that none works with an outdated list."""
    descriptor = os.open(photos, os.O_RDONLY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def _photos_by_name(folder: Path) -> dict[str, PhotoRecord]:
    """List a folder by the names the gallery shows."""
    return {record.rel_posix: record for record in scan_photos(folder)}


def _add_photos(sources: Sequence[PhotoRecord], photos: Path) -> int:
    """Put photos into the gallery and return how many of them failed."""
    staging = photos / STAGING_NAME
    # A run that was killed leaves its last photo here.
    shutil.rmtree(staging, ignore_errors=True)
    if not sources:
        return 0
    staging.mkdir()
    staged = staging / "photo"
    failed = 0
    for source in sources:
        target = photos / source.rel_posix
        try:
            _stage(source, staged)
            target.parent.mkdir(parents=True, exist_ok=True)
            staged.replace(target)
        except (OSError, ValueError) as exc:
            # Showing the full photo instead would leave thumbnails and
            # videos of it behind.
            sys.stderr.write(f"Skipping {source.rel_posix}: {exc}\n")
            staged.unlink(missing_ok=True)
            failed += 1
    shutil.rmtree(staging)
    return failed


def _is_current(source: PhotoRecord, current: PhotoRecord) -> bool:
    """Tell whether the gallery already shows this version of a photo."""
    if current.mtime_ns != source.mtime_ns:
        return False
    # A cropped photo has its own size.
    return (
        current.size == source.size or framing_of(source.path.name) is not None
    )


def _stage(source: PhotoRecord, staged: Path) -> None:
    """Prepare the file the gallery shows for one photo.

    Raises:
        ValueError: If a magnified photo cannot be cropped.
    """
    framing = framing_of(source.path.name)
    if framing is None:
        os.link(source.path, staged)
        return
    try:
        save_framed_jpeg(source.path, staged, framing)
    except Exception as exc:
        # A damaged file can make Pillow raise almost anything.
        msg = f"it cannot be cropped ({type(exc).__name__}: {exc})"
        raise ValueError(msg) from exc
    os.utime(staged, ns=(source.mtime_ns, source.mtime_ns))


def _parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse CLI arguments for the gallery sync entrypoint."""
    parser = argparse.ArgumentParser(
        description="Fill the gallery folder from a copy of the Pi's photos."
    )
    parser.add_argument(
        "--incoming",
        type=Path,
        required=True,
        help="Exact copy of the Pi's photo folder.",
    )
    parser.add_argument(
        "--photos",
        type=Path,
        required=True,
        help="Gallery folder on the same volume.",
    )
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """Run the gallery sync from the command line."""
    args = _parse_args(argv)
    report = sync_gallery(args.incoming, args.photos)
    sys.stdout.write(
        f"Gallery ready (added={report.added}, removed={report.removed}, "
        f"failed={report.failed})\n"
    )
    return 0 if report.failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
