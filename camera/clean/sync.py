"""Sync SAM 3.1 vehicle masks, clean stills, and vehicle-free timelapses."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import tempfile
import time
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path

from PIL import Image, ImageOps
from pydantic import (
    ConfigDict,
    Field,
    TypeAdapter,
    ValidationError,
    model_validator,
)
from pydantic.dataclasses import dataclass

from camera.clean.plate import (
    DEFAULT_DILATE_PX,
    CleanPlateFn,
    VehicleMaskerFn,
    build_sam3_masker,
    remove_masked_vehicles,
)
from camera.timelapse import (
    FULL_RES_FRAME_QUALITY,
    IMAGE_SUFFIXES,
    STREAM_DEFS,
    PhotoRecord,
    encode_video,
    load_existing_manifest,
    scan_photos,
    stream_frames,
    web_playback_dimensions,
    write_manifest,
)

CLEAN_MANIFEST_NAME = "clean-manifest.json"
CLEAN_MANIFEST_VERSION = 1
VEHICLE_MASKS_DIRNAME = "vehicle-masks"
CLEAN_PHOTOS_DIRNAME = "clean"
MASK_SPEC_VERSION = 1

DEFAULT_CLEAN_MODEL_ID = "unsloth/sam3.1"
DEFAULT_CLEAN_MODEL_LABEL = "sam3.1"
DEFAULT_VEHICLE_PROMPTS: tuple[str, ...] = ("car", "truck", "van", "bus")
DEFAULT_THRESHOLD = 0.35
DEFAULT_MASK_THRESHOLD = 0.5
DEFAULT_TILE_COLS = 3
DEFAULT_TILE_ROWS = 2
DEFAULT_TILE_OVERLAP = 0.15
DEFAULT_MAX_NEIGHBORS = 12
DEFAULT_CLEAN_FPS = 4
DEFAULT_CLEAN_CRF = 20
MIN_STREAM_PHOTOS = 2

STREAM_LABELS: dict[str, str] = dict(STREAM_DEFS)


@dataclass(frozen=True, config=ConfigDict(extra="forbid"))
class CleanSyncConfig:
    """Configuration for SAM 3.1 vehicle removal and clean timelapse builds."""

    photos_dir: Path
    cache_dir: Path
    output_dir: Path
    model_id: str = DEFAULT_CLEAN_MODEL_ID
    model_label: str = DEFAULT_CLEAN_MODEL_LABEL
    prompts: tuple[str, ...] = DEFAULT_VEHICLE_PROMPTS
    threshold: float = Field(default=DEFAULT_THRESHOLD, gt=0.0, lt=1.0)
    mask_threshold: float = Field(
        default=DEFAULT_MASK_THRESHOLD, gt=0.0, lt=1.0
    )
    tile_cols: int = Field(default=DEFAULT_TILE_COLS, ge=1, le=8)
    tile_rows: int = Field(default=DEFAULT_TILE_ROWS, ge=1, le=8)
    tile_overlap: float = Field(default=DEFAULT_TILE_OVERLAP, ge=0.0, le=0.45)
    dilate_px: int = Field(default=DEFAULT_DILATE_PX, ge=0, le=64)
    max_neighbors: int = Field(default=DEFAULT_MAX_NEIGHBORS, ge=0, le=24)
    fps: int = Field(default=DEFAULT_CLEAN_FPS, ge=1, le=60)
    width: int | None = Field(default=None, ge=2)
    height: int | None = Field(default=None, ge=2)
    crf: int = Field(default=DEFAULT_CLEAN_CRF, ge=0, le=51)
    ffmpeg_bin: str = "ffmpeg"
    force: bool = False

    @model_validator(mode="after")
    def _validate_prompts(self) -> CleanSyncConfig:
        """Require at least one non-empty vehicle concept prompt."""
        if not self.prompts or any(not p.strip() for p in self.prompts):
            msg = "prompts must contain at least one non-empty concept."
            raise ValueError(msg)
        return self


@dataclass(frozen=True, config=ConfigDict(extra="forbid"))
class CleanSyncReport:
    """Summary returned by :func:`sync_clean_timelapses`."""

    masks_generated: int
    masks_cached: int
    photos_cleaned: int
    photos_cached: int
    streams_built: int
    streams_skipped: int
    pruned: int
    failed: int


@dataclass(frozen=True, config=ConfigDict(extra="forbid"))
class CleanPhotoEntry:
    """How a cached clean photo was made."""

    fingerprint: str
    neighbors: tuple[str, ...]


_CLEAN_INDEX_ADAPTER = TypeAdapter(dict[str, CleanPhotoEntry])


def _mask_spec(config: CleanSyncConfig) -> dict[str, object]:
    """Return parameters affecting cached vehicle segmentation masks."""
    return {
        "specVersion": MASK_SPEC_VERSION,
        "modelId": config.model_id,
        "prompts": list(config.prompts),
        "threshold": config.threshold,
        "maskThreshold": config.mask_threshold,
        "tileCols": config.tile_cols,
        "tileRows": config.tile_rows,
        "tileOverlap": config.tile_overlap,
    }


def mask_cache_key(record: PhotoRecord, config: CleanSyncConfig) -> str:
    """Return deterministic PNG cache filename for one photo's vehicle mask."""
    payload = {
        "photo": [record.rel_posix, record.size, record.mtime_ns],
        "spec": _mask_spec(config),
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest() + ".png"


def clean_photo_key(record: PhotoRecord) -> str:
    """Return deterministic JPEG filename for a cleaned photo."""
    return (
        hashlib.sha256(record.rel_posix.encode("utf-8")).hexdigest() + ".jpg"
    )


def _clean_photo_fingerprint(
    record: PhotoRecord,
    neighbors: Sequence[PhotoRecord],
    config: CleanSyncConfig,
) -> str:
    """Return hash capturing target photo, mask spec, and chosen neighbors."""
    payload = {
        "target": [record.rel_posix, record.size, record.mtime_ns],
        "neighbors": [[n.rel_posix, n.size, n.mtime_ns] for n in neighbors],
        "spec": _mask_spec(config),
        "dilatePx": config.dilate_px,
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _clean_stream_fingerprint(
    frames: Sequence[PhotoRecord],
    clean_paths: Sequence[Path],
    config: CleanSyncConfig,
    dims: tuple[int, int],
) -> str:
    """Return hash capturing clean frame files and video encoding settings."""
    file_entries = []
    for frame, clean_path in zip(frames, clean_paths, strict=True):
        stat = clean_path.stat()
        file_entries.append([frame.rel_posix, stat.st_size, stat.st_mtime_ns])
    payload = {
        "version": CLEAN_MANIFEST_VERSION,
        "fps": config.fps,
        "width": dims[0],
        "height": dims[1],
        "crf": config.crf,
        "model": config.model_label,
        "frames": file_entries,
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _load_oriented_rgb(path: Path) -> Image.Image:
    """Open ``path``, apply EXIF orientation, and convert to RGB."""
    with Image.open(path) as raw:
        oriented = ImageOps.exif_transpose(raw)
        return (
            oriented.convert("RGB")
            if oriented.mode != "RGB"
            else oriented.copy()
        )


def _save_atomic_image(
    image: Image.Image, target: Path, fmt: str, *, quality: int = 95
) -> None:
    """Atomically write an image file with ``0644`` permissions."""
    target.parent.mkdir(parents=True, exist_ok=True)
    suffix = target.suffix or ".img"
    fd, tmp_name = tempfile.mkstemp(
        prefix=".tmp-clean-", suffix=suffix, dir=target.parent
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as stream:
            if fmt.upper() == "JPEG":
                image.save(
                    stream,
                    "JPEG",
                    quality=quality,
                    optimize=True,
                    progressive=True,
                )
            else:
                image.save(stream, fmt, optimize=True)
        tmp_path.chmod(0o644)
        tmp_path.replace(target)
    finally:
        tmp_path.unlink(missing_ok=True)


def _select_neighbors(
    target: PhotoRecord,
    pool: Sequence[PhotoRecord],
    max_neighbors: int,
) -> list[PhotoRecord]:
    """Select closest temporal neighbors, preferring the same capture kind."""
    if max_neighbors <= 0:
        return []
    candidates = [item for item in pool if item.rel_posix != target.rel_posix]
    candidates.sort(
        key=lambda item: (
            0 if item.kind == target.kind else 1,
            abs(item.mtime_ns - target.mtime_ns),
            item.rel_posix,
        )
    )
    return candidates[:max_neighbors]


def _is_file_nonempty(path: Path) -> bool:
    """Return True when ``path`` exists as a non-empty regular file."""
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def _load_clean_index(index_path: Path) -> dict[str, CleanPhotoEntry]:
    """Load how each cached clean photo was made from ``.index.json``."""
    try:
        return _CLEAN_INDEX_ADAPTER.validate_json(index_path.read_bytes())
    except (OSError, ValidationError):
        return {}


def _can_keep_clean_photo(
    entry: CleanPhotoEntry,
    record: PhotoRecord,
    neighbors: Sequence[PhotoRecord],
    records: Mapping[str, PhotoRecord],
    config: CleanSyncConfig,
) -> bool:
    """Return True when a clean photo still matches what it was made from.

    The check uses the neighbors it was made with, so a new photo leaves
    older clean photos alone. One that changed or is gone alters the
    fingerprint. ``neighbors`` are the ones the photo would get now.
    """
    used = [records[path] for path in entry.neighbors if path in records]
    return (
        len(neighbors) <= len(used) <= config.max_neighbors
        and _clean_photo_fingerprint(record, used, config) == entry.fingerprint
    )


def _prune_directory(folder: Path, expected: set[str]) -> int:
    """Delete non-hidden files in ``folder`` absent from ``expected``."""
    pruned = 0
    for entry in folder.iterdir():
        if entry.name.startswith("."):
            continue
        if entry.is_file() and entry.name not in expected:
            entry.unlink(missing_ok=True)
            pruned += 1
    return pruned


def _resolve_clean_dims(
    paths: Sequence[Path], width: int | None, height: int | None
) -> tuple[int, int]:
    """Resolve even target video dimensions matching cleaned frame sizes."""
    if width and height:
        return (max(2, width - (width % 2)), max(2, height - (height % 2)))
    best: tuple[int, int] | None = None
    for path in paths:
        with Image.open(path) as img:
            w, h = img.size
        even = (max(2, w - (w % 2)), max(2, h - (h % 2)))
        if best is None or (even[0] * even[1]) > (best[0] * best[1]):
            best = even
    return best or (1920, 1280)


def _default_clean_plate(
    target_image: Image.Image,
    target_mask: Image.Image,
    neighbors: Sequence[tuple[Image.Image, Image.Image]],
    dilate_px: int,
) -> Image.Image:
    """Invoke :func:`remove_masked_vehicles` with positional arguments."""
    return remove_masked_vehicles(
        target_image, target_mask, neighbors, dilate_px=dilate_px
    )


def _ensure_masks(
    scheduled: Sequence[PhotoRecord],
    masks_dir: Path,
    config: CleanSyncConfig,
    masker_factory: Callable[[CleanSyncConfig], VehicleMaskerFn],
) -> tuple[dict[str, Path], int, int, int]:
    """Generate missing vehicle masks lazily and return mask path mapping."""
    mask_paths: dict[str, Path] = {}
    pending: list[tuple[PhotoRecord, Path]] = []
    cached = 0
    for record in scheduled:
        target = masks_dir / mask_cache_key(record, config)
        if not config.force and _is_file_nonempty(target):
            mask_paths[record.rel_posix] = target
            cached += 1
        else:
            pending.append((record, target))

    generated = 0
    failed = 0
    if pending:
        masker = masker_factory(config)
        for record, target in pending:
            try:
                image = _load_oriented_rgb(record.path)
                mask = masker(image)
                _save_atomic_image(mask.convert("L"), target, "PNG")
                mask_paths[record.rel_posix] = target
                generated += 1
            except (OSError, RuntimeError, ValueError) as exc:
                failed += 1
                sys.stderr.write(
                    f"Vehicle mask failed for {record.rel_posix}: {exc}\n"
                )
    return mask_paths, generated, cached, failed


def _ensure_clean_photos(
    scheduled: Sequence[PhotoRecord],
    mask_paths: dict[str, Path],
    clean_dir: Path,
    config: CleanSyncConfig,
    cleaner: CleanPlateFn,
) -> tuple[dict[str, Path], int, int, int]:
    """Render vehicle-free JPEGs for scheduled photos using cached masks."""
    index_path = clean_dir / ".index.json"
    clean_index = {} if config.force else _load_clean_index(index_path)
    next_index: dict[str, CleanPhotoEntry] = {}
    records = {record.rel_posix: record for record in scheduled}
    clean_paths: dict[str, Path] = {}
    cleaned = 0
    cached = 0
    failed = 0

    for record in scheduled:
        mask_path = mask_paths.get(record.rel_posix)
        if mask_path is None:
            continue
        key = clean_photo_key(record)
        out_path = clean_dir / key
        neighbors = [
            item
            for item in _select_neighbors(
                record, scheduled, config.max_neighbors
            )
            if item.rel_posix in mask_paths
        ]
        entry = clean_index.get(key)
        if (
            entry is not None
            and _can_keep_clean_photo(
                entry, record, neighbors, records, config
            )
            and _is_file_nonempty(out_path)
        ):
            clean_paths[record.rel_posix] = out_path
            next_index[key] = entry
            cached += 1
            continue
        try:
            target_rgb = _load_oriented_rgb(record.path)
            with Image.open(mask_path) as raw_mask:
                target_mask = raw_mask.convert("L")
            neighbor_data: list[tuple[Image.Image, Image.Image]] = []
            for neighbor in neighbors:
                n_mask_path = mask_paths[neighbor.rel_posix]
                n_rgb = _load_oriented_rgb(neighbor.path)
                with Image.open(n_mask_path) as raw_n_mask:
                    n_mask = raw_n_mask.convert("L")
                neighbor_data.append((n_rgb, n_mask))
            cleaned_img = cleaner(
                target_rgb, target_mask, neighbor_data, config.dilate_px
            )
            _save_atomic_image(
                cleaned_img,
                out_path,
                "JPEG",
                quality=FULL_RES_FRAME_QUALITY,
            )
            clean_paths[record.rel_posix] = out_path
            next_index[key] = CleanPhotoEntry(
                fingerprint=_clean_photo_fingerprint(
                    record, neighbors, config
                ),
                neighbors=tuple(item.rel_posix for item in neighbors),
            )
            cleaned += 1
        except (OSError, RuntimeError, ValueError) as exc:
            failed += 1
            sys.stderr.write(
                f"Clean photo build failed for {record.rel_posix}: {exc}\n"
            )

    write_manifest(
        index_path,
        _CLEAN_INDEX_ADAPTER.dump_python(next_index, mode="json"),
    )
    return clean_paths, cleaned, cached, failed


def _ensure_clean_web_video(
    stream_id: str,
    frame_files: list[Path],
    dims: tuple[int, int],
    config: CleanSyncConfig,
    *,
    rebuild: bool,
) -> None:
    target_web_mp4 = config.output_dir / f"{stream_id}-clean-web.mp4"
    web_dims = web_playback_dimensions(dims[0], dims[1])
    if web_dims is None:
        target_web_mp4.unlink(missing_ok=True)
        return
    if not rebuild and _is_file_nonempty(target_web_mp4):
        return
    try:
        encode_video(
            frame_files,
            target_web_mp4,
            fps=config.fps,
            width=web_dims[0],
            height=web_dims[1],
            crf=config.crf,
            ffmpeg_bin=config.ffmpeg_bin,
            web_safe=True,
        )
    except (OSError, RuntimeError, ValueError) as exc:
        sys.stderr.write(
            f"Clean web timelapse encode failed for {stream_id}: {exc}\n"
        )


def _remove_clean_stream(output_dir: Path, stream_id: str) -> bool:
    removed = False
    for suffix in ("-clean.mp4", "-clean-web.mp4"):
        path = output_dir / f"{stream_id}{suffix}"
        if path.exists():
            path.unlink(missing_ok=True)
            removed = True
    return removed


def sync_clean_timelapses(
    config: CleanSyncConfig,
    *,
    masker_factory: Callable[[CleanSyncConfig], VehicleMaskerFn] | None = None,
    cleaner: CleanPlateFn | None = None,
) -> CleanSyncReport:
    """Segment vehicles with SAM 3.1, build clean stills, and encode MP4s.

    Args:
        config: Paths, SAM 3.1 parameters, neighbor budget, and FFmpeg options.
        masker_factory: Optional factory override for tests; defaults to
            Hugging Face Transformers ``Sam3Model``.
        cleaner: Optional clean-plate compositing override for tests.

    Returns:
        A :class:`CleanSyncReport` summarizing cached, generated, pruned, and
        failed artifacts.
    """
    records = scan_photos(config.photos_dir)
    scheduled = [
        record
        for record in records
        if record.kind is not None
        and record.path.suffix.lower() in IMAGE_SUFFIXES
    ]
    masks_dir = config.cache_dir / VEHICLE_MASKS_DIRNAME
    clean_dir = config.cache_dir / CLEAN_PHOTOS_DIRNAME
    masks_dir.mkdir(parents=True, exist_ok=True)
    clean_dir.mkdir(parents=True, exist_ok=True)
    config.output_dir.mkdir(parents=True, exist_ok=True)

    factory = masker_factory or build_sam3_masker
    plate_cleaner = cleaner or _default_clean_plate
    mask_paths, masks_gen, masks_cached, mask_failed = _ensure_masks(
        scheduled, masks_dir, config, factory
    )
    clean_paths, photos_cleaned, photos_cached, clean_failed = (
        _ensure_clean_photos(
            scheduled, mask_paths, clean_dir, config, plate_cleaner
        )
    )

    manifest_path = config.output_dir / CLEAN_MANIFEST_NAME
    existing = {} if config.force else load_existing_manifest(manifest_path)
    streams_out: list[dict[str, object]] = []
    streams_built = 0
    streams_skipped = 0
    stream_failed = 0
    changed = False

    for stream_id, label in STREAM_DEFS:
        frames = [
            frame
            for frame in stream_frames(records, stream_id)
            if frame.rel_posix in clean_paths
        ]
        target_mp4 = config.output_dir / f"{stream_id}-clean.mp4"
        if len(frames) < MIN_STREAM_PHOTOS:
            changed = (
                _remove_clean_stream(config.output_dir, stream_id) or changed
            )
            continue
        frame_files = [clean_paths[frame.rel_posix] for frame in frames]
        dims = _resolve_clean_dims(frame_files, config.width, config.height)
        fingerprint = _clean_stream_fingerprint(
            frames, frame_files, config, dims
        )
        previous = existing.get(stream_id)
        if (
            previous is not None
            and previous.get("fingerprint") == fingerprint
            and _is_file_nonempty(target_mp4)
        ):
            _ensure_clean_web_video(
                stream_id, frame_files, dims, config, rebuild=False
            )
            streams_out.append(previous)
            streams_skipped += 1
            continue
        try:
            encode_video(
                frame_files,
                target_mp4,
                fps=config.fps,
                width=dims[0],
                height=dims[1],
                crf=config.crf,
                ffmpeg_bin=config.ffmpeg_bin,
            )
            _ensure_clean_web_video(
                stream_id, frame_files, dims, config, rebuild=True
            )
            timestamps = [frame.mtime_ns // 1_000_000_000 for frame in frames]
            streams_out.append(
                {
                    "id": stream_id,
                    "label": label,
                    "frames": len(frames),
                    "fps": config.fps,
                    "width": dims[0],
                    "height": dims[1],
                    "duration": round(len(frames) / config.fps, 3),
                    "bytes": target_mp4.stat().st_size,
                    "from": timestamps[0],
                    "to": timestamps[-1],
                    "timestamps": timestamps,
                    "fingerprint": fingerprint,
                    "model": config.model_label,
                }
            )
            streams_built += 1
            changed = True
        except (OSError, RuntimeError, ValueError) as exc:
            stream_failed += 1
            sys.stderr.write(
                f"Clean timelapse encode failed for {stream_id}: {exc}\n"
            )

    if changed or not manifest_path.is_file():
        payload: dict[str, object] = {
            "updatedAt": int(time.time()) if streams_out else None,
            "streams": streams_out,
        }
        write_manifest(manifest_path, payload)

    expected_masks = {mask_cache_key(rec, config) for rec in scheduled}
    expected_clean = {clean_photo_key(rec) for rec in scheduled}
    pruned = _prune_directory(masks_dir, expected_masks) + _prune_directory(
        clean_dir, expected_clean
    )
    total_failed = mask_failed + clean_failed + stream_failed
    return CleanSyncReport(
        masks_generated=masks_gen,
        masks_cached=masks_cached,
        photos_cleaned=photos_cleaned,
        photos_cached=photos_cached,
        streams_built=streams_built,
        streams_skipped=streams_skipped,
        pruned=pruned,
        failed=total_failed,
    )


def _parse_prompts(raw: str) -> tuple[str, ...]:
    """Split comma-separated vehicle prompts into a deduplicated tuple."""
    parts = [part.strip() for part in raw.split(",") if part.strip()]
    return tuple(dict.fromkeys(parts))


def _parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse CLI arguments for the SAM 3.1 clean timelapse sync tool."""
    parser = argparse.ArgumentParser(
        description=(
            "Remove vehicles with SAM 3.1 + temporal clean plates and encode "
            "clean raw timelapses."
        )
    )
    parser.add_argument("--photos", type=Path, required=True)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--model", default=DEFAULT_CLEAN_MODEL_ID)
    parser.add_argument("--model-label", default=DEFAULT_CLEAN_MODEL_LABEL)
    parser.add_argument(
        "--prompts",
        default=",".join(DEFAULT_VEHICLE_PROMPTS),
        help="Comma-separated vehicle prompts (default: car,truck,van,bus).",
    )
    parser.add_argument("--threshold", type=float, default=DEFAULT_THRESHOLD)
    parser.add_argument(
        "--mask-threshold", type=float, default=DEFAULT_MASK_THRESHOLD
    )
    parser.add_argument("--tile-cols", type=int, default=DEFAULT_TILE_COLS)
    parser.add_argument("--tile-rows", type=int, default=DEFAULT_TILE_ROWS)
    parser.add_argument(
        "--tile-overlap", type=float, default=DEFAULT_TILE_OVERLAP
    )
    parser.add_argument("--dilate-px", type=int, default=DEFAULT_DILATE_PX)
    parser.add_argument(
        "--max-neighbors", type=int, default=DEFAULT_MAX_NEIGHBORS
    )
    parser.add_argument("--fps", type=int, default=DEFAULT_CLEAN_FPS)
    parser.add_argument("--width", type=int, default=0)
    parser.add_argument("--height", type=int, default=0)
    parser.add_argument("--crf", type=int, default=DEFAULT_CLEAN_CRF)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--force", action="store_true")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """Run SAM 3.1 vehicle removal and clean timelapse encoding."""
    args = _parse_args(argv)
    report = sync_clean_timelapses(
        CleanSyncConfig(
            photos_dir=args.photos,
            cache_dir=args.cache,
            output_dir=args.output,
            model_id=args.model,
            model_label=args.model_label,
            prompts=_parse_prompts(args.prompts),
            threshold=args.threshold,
            mask_threshold=args.mask_threshold,
            tile_cols=args.tile_cols,
            tile_rows=args.tile_rows,
            tile_overlap=args.tile_overlap,
            dilate_px=args.dilate_px,
            max_neighbors=args.max_neighbors,
            fps=args.fps,
            width=args.width or None,
            height=args.height or None,
            crf=args.crf,
            ffmpeg_bin=args.ffmpeg,
            force=args.force,
        )
    )
    sys.stdout.write(
        "Clean timelapse ready "
        f"(masks_generated={report.masks_generated}, "
        f"masks_cached={report.masks_cached}, "
        f"photos_cleaned={report.photos_cleaned}, "
        f"photos_cached={report.photos_cached}, "
        f"streams_built={report.streams_built}, "
        f"streams_skipped={report.streams_skipped}, "
        f"pruned={report.pruned}, failed={report.failed})\n"
    )
    return 0 if report.failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
