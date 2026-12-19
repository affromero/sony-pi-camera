"""Generate cached grayscale depth maps for photos using Apple Depth Pro 2."""

from __future__ import annotations

import argparse
import importlib
import math
import os
import sys
import tempfile
from collections.abc import Callable, Sequence
from functools import partial
from pathlib import Path
from typing import Protocol

from PIL import Image, ImageFilter
from pydantic import ConfigDict, Field, model_validator
from pydantic.dataclasses import dataclass

from camera.timelapse import IMAGE_SUFFIXES, cache_key, scan_photos

VALID_DEPTH_SOURCE_KINDS: frozenset[str] = frozenset({"raw", "clean"})
CLEAN_PHOTOS_DIRNAME = "clean"
CLEAN_DEPTH_DIRNAME = "clean-depth"

DEPTH_MAX_DIM = 0
DEPTH_QUALITY = 90
DEPTH_SPEC = f"depthpro2-b-native-x{DEPTH_QUALITY}"
DEFAULT_MODEL_ID = "apple/DepthPro2-B"
MIN_DEPTH_METERS = 0.5
MIN_DISPARITY_SPAN = 1e-9
LOW_PERCENTILE = 0.02
HIGH_PERCENTILE = 0.98
GAUSSIAN_BLUR_RADIUS = 1.0
ROTATED_EXIF_ORIENTATIONS = {5, 6, 7, 8}
EXIF_ORIENTATION_TAG = 274


@dataclass(frozen=True, config=ConfigDict(extra="forbid"))
class DepthSyncConfig:
    """Configuration for syncing cached photo depth maps.

    Attributes:
        photos_dir: Directory containing archived camera photos.
        cache_dir: Root cache directory containing ``depth/``.
        model_id: Hugging Face model ID for Apple Depth Pro 2.
        max_dim: Longest output edge in pixels for cached depth JPEGs.
        force: Recompute all depth maps even when cached files look fresh.
    """

    photos_dir: Path
    cache_dir: Path
    source_kind: str = "raw"
    model_id: str = DEFAULT_MODEL_ID
    max_dim: int = Field(default=DEPTH_MAX_DIM, ge=0, le=12000)
    force: bool = False

    @model_validator(mode="after")
    def _validate_source_kind(self) -> DepthSyncConfig:
        if self.source_kind not in VALID_DEPTH_SOURCE_KINDS:
            msg = f"Unsupported depth source_kind: {self.source_kind}"
            raise ValueError(msg)
        return self


@dataclass(frozen=True, config=ConfigDict(extra="forbid"))
class DepthSyncReport:
    """Outcome summary returned by :func:`sync_depth_cache`.

    Attributes:
        generated: Number of depth maps newly computed and written.
        skipped: Number of up-to-date cached depth maps reused.
        pruned: Number of orphaned cached depth maps removed.
        failed: Number of photos skipped because inference or IO failed.
    """

    generated: int
    skipped: int
    pruned: int
    failed: int


class DepthEstimatorFn(Protocol):
    """Callable producing a 2D row-major metric depth grid in meters."""

    def __call__(self, source: Path) -> Sequence[Sequence[float]]:
        """Estimate metric depth in meters for ``source``."""


def _percentile(sorted_values: list[float], fraction: float) -> float:
    """Return the linear-interpolated percentile from sorted finite values."""
    if not sorted_values:
        return 0.0
    if len(sorted_values) == 1:
        return sorted_values[0]
    pos = fraction * (len(sorted_values) - 1)
    lo = math.floor(pos)
    hi = min(len(sorted_values) - 1, lo + 1)
    weight = pos - lo
    return sorted_values[lo] * (1.0 - weight) + sorted_values[hi] * weight


def normalize_depth_to_uint8(
    depth_meters: Sequence[Sequence[float]],
) -> Image.Image:
    """Convert metric depth (meters) to a back-to-front 8-bit grayscale map.

    Uses inverse depth (disparity = ``1 / depth_m``) clipped to robust
    percentiles so outdoor scenes spread evenly across ``0..255`` with
    ``0`` at the farthest background (sky/horizon) and ``255`` at the
    closest foreground/bottom.

    Args:
        depth_meters: 2D row-major depth values in meters.

    Returns:
        8-bit ``L``-mode Pillow image matching ``depth_meters`` dimensions.
    """
    height = len(depth_meters)
    if height == 0 or len(depth_meters[0]) == 0:
        msg = "Depth map must be non-empty."
        raise ValueError(msg)
    width = len(depth_meters[0])
    disparities: list[float] = []
    for row in depth_meters:
        if len(row) != width:
            msg = "Depth map rows must have uniform width."
            raise ValueError(msg)
        for value in row:
            numeric = float(value)
            if not math.isfinite(numeric) or numeric <= 0.0:
                disparities.append(0.0)
            else:
                disparities.append(1.0 / max(numeric, MIN_DEPTH_METERS))

    finite_sorted = sorted(disparities)
    lo = _percentile(finite_sorted, LOW_PERCENTILE)
    hi = _percentile(finite_sorted, HIGH_PERCENTILE)
    span = hi - lo
    if span <= MIN_DISPARITY_SPAN:
        pixels = bytes(len(disparities))
    else:
        scale = 255.0 / span
        pixels = bytes(
            min(255, max(0, round((val - lo) * scale))) for val in disparities
        )
    return Image.frombytes("L", (width, height), pixels)


def _source_oriented_size(source: Path) -> tuple[int, int]:
    """Return EXIF-oriented ``(width, height)`` of ``source``."""
    with Image.open(source) as raw:
        width, height = raw.size
        exif = raw.getexif()
        orientation = exif.get(EXIF_ORIENTATION_TAG, 1)
    if (
        isinstance(orientation, int)
        and orientation in ROTATED_EXIF_ORIENTATIONS
    ):
        return (height, width)
    return (width, height)


def _save_depth_jpeg(
    image: Image.Image,
    target: Path,
    max_dim: int,
    target_size: tuple[int, int] | None = None,
) -> None:
    """Smooth, resize to native or capped size, and atomically write JPEG."""
    target.parent.mkdir(parents=True, exist_ok=True)
    rendered = image.copy()
    if GAUSSIAN_BLUR_RADIUS > 0.0:
        rendered = rendered.filter(
            ImageFilter.GaussianBlur(radius=GAUSSIAN_BLUR_RADIUS)
        )
    if max_dim > 0:
        rendered.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
    elif target_size is not None and rendered.size != target_size:
        rendered = rendered.resize(target_size, Image.Resampling.BICUBIC)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".tmp-depth-", suffix=".jpg", dir=target.parent
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as stream:
            rendered.save(
                stream,
                "JPEG",
                quality=DEPTH_QUALITY,
                optimize=True,
                progressive=True,
            )
        tmp_path.chmod(0o644)
        tmp_path.replace(target)
    finally:
        tmp_path.unlink(missing_ok=True)


INPUT_MAX_DIM = 1536


def _build_depth_pro_2_estimator(
    model_id: str, max_dim: int
) -> DepthEstimatorFn:
    """Load Apple Depth Pro 2 lazily and return a single-image estimator."""
    torch = importlib.import_module("torch")
    nn_functional = importlib.import_module("torch.nn.functional")
    numpy = importlib.import_module("numpy")
    depth_mod = importlib.import_module("depth_pro_2")
    model_mod = importlib.import_module("depth_pro_2.model")

    mps_backend = getattr(torch.backends, "mps", None)
    use_mps = bool(mps_backend is not None and mps_backend.is_available())
    device = torch.device("mps" if use_mps else "cpu")
    precision = torch.float16 if use_mps else torch.float32
    model = (
        depth_mod.DepthPro2.from_pretrained(model_id, precision=precision)
        .to(device)
        .eval()
    )
    transform = partial(model_mod.to_normalized_tensor, device=device)

    def estimate(source: Path) -> Sequence[Sequence[float]]:
        image, f_px = depth_mod.load_rgb(str(source))
        orig_h, orig_w = int(image.shape[0]), int(image.shape[1])
        longest = max(orig_h, orig_w)
        if longest > INPUT_MAX_DIM:
            scale = INPUT_MAX_DIM / longest
            new_w = max(1, round(orig_w * scale))
            new_h = max(1, round(orig_h * scale))
            resized = Image.fromarray(image).resize(
                (new_w, new_h), Image.Resampling.LANCZOS
            )
            image = numpy.asarray(resized)
            if f_px is not None:
                f_px = float(f_px) * (new_w / orig_w)
        with torch.inference_mode():
            output = model.infer(transform(image), f_px=f_px)
            raw_depth = output.get("depth")
            if raw_depth is not None:
                depth_tensor = raw_depth.float()
            else:
                inv_depth = output["inverse_depth"].float()
                inv_scale = max(float(inv_depth.max().item()), 1e-6)
                depth_tensor = inv_scale / torch.clamp(inv_depth, min=1e-6)
            out_h, out_w = (
                int(depth_tensor.shape[0]),
                int(depth_tensor.shape[1]),
            )
            out_longest = max(out_h, out_w)
            if max_dim > 0 and out_longest > max_dim:
                down = max_dim / out_longest
                target_h = max(1, round(out_h * down))
                target_w = max(1, round(out_w * down))
                depth_tensor = (
                    nn_functional.interpolate(
                        depth_tensor.unsqueeze(0).unsqueeze(0),
                        size=(target_h, target_w),
                        mode="bilinear",
                        align_corners=False,
                    )
                    .squeeze(0)
                    .squeeze(0)
                )
        return depth_tensor.cpu().tolist()

    return estimate


def _is_cached_fresh(source: Path, target: Path) -> bool:
    """Return True when ``target`` exists, is non-empty, and >= source time."""
    try:
        src_stat = source.stat()
        dst_stat = target.stat()
    except OSError:
        return False
    return (
        dst_stat.st_size > 0 and dst_stat.st_mtime_ns >= src_stat.st_mtime_ns
    )


def _prune_orphaned_depths(depth_dir: Path, expected: set[str]) -> int:
    """Delete cached depth files whose source photos no longer exist."""
    pruned = 0
    for entry in depth_dir.iterdir():
        if entry.name.startswith("."):
            continue
        if entry.is_file() and entry.name not in expected:
            entry.unlink(missing_ok=True)
            pruned += 1
    return pruned


def _render_pending_depths(
    pending: list[tuple[Path, Path, str]],
    estimator: DepthEstimatorFn,
    max_dim: int,
) -> tuple[int, int]:
    """Run depth inference for pending photos and return counts."""
    generated = 0
    failed = 0
    for source, target, rel_posix in pending:
        try:
            target_size = (
                _source_oriented_size(source) if max_dim == 0 else None
            )
            depth_grid = estimator(source)
            depth_img = normalize_depth_to_uint8(depth_grid)
            _save_depth_jpeg(depth_img, target, max_dim, target_size)
            generated += 1
        except (OSError, RuntimeError, ValueError) as exc:
            failed += 1
            sys.stderr.write(f"Skipping depth map for {rel_posix}: {exc}\n")
    return generated, failed


def sync_depth_cache(
    config: DepthSyncConfig,
    *,
    estimator_factory: Callable[[str], DepthEstimatorFn] | None = None,
) -> DepthSyncReport:
    """Sync depth map JPEGs in ``config.cache_dir / 'depth'``.

    Loads the depth model lazily only if at least one photo needs a new or
    refreshed depth map.

    Args:
        config: Directory paths, model ID, output dimension, and force flag.
        estimator_factory: Optional factory for tests; defaults to Apple
            Depth Pro 2.

    Returns:
        A :class:`DepthSyncReport` summarizing generated, skipped, pruned,
        and failed files.
    """
    records = scan_photos(config.photos_dir)
    is_clean = config.source_kind == "clean"
    clean_dir = config.cache_dir / CLEAN_PHOTOS_DIRNAME
    depth_dir = config.cache_dir / (
        CLEAN_DEPTH_DIRNAME if is_clean else "depth"
    )
    depth_dir.mkdir(parents=True, exist_ok=True)
    spec_path = depth_dir / ".spec"
    dim_label = "native" if config.max_dim == 0 else str(config.max_dim)
    spec_text = f"{config.model_id}:{dim_label}x{DEPTH_QUALITY}"
    try:
        force = config.force or (
            spec_path.read_text(encoding="utf-8").strip() != spec_text
        )
    except OSError:
        force = True

    expected: set[str] = set()
    pending: list[tuple[Path, Path, str]] = []
    skipped = 0
    for record in records:
        if record.path.suffix.lower() not in IMAGE_SUFFIXES:
            continue
        key = cache_key(record.rel_posix)
        source_path = clean_dir / key if is_clean else record.path
        if is_clean and not source_path.is_file():
            continue
        expected.add(key)
        target = depth_dir / key
        if not force and _is_cached_fresh(source_path, target):
            skipped += 1
        else:
            pending.append((source_path, target, record.rel_posix))

    generated = 0
    failed = 0
    if pending:
        estimator = (
            estimator_factory(config.model_id)
            if estimator_factory is not None
            else _build_depth_pro_2_estimator(config.model_id, config.max_dim)
        )
        generated, failed = _render_pending_depths(
            pending, estimator, config.max_dim
        )

    if force and failed == 0:
        spec_path.write_text(spec_text + "\n", encoding="utf-8")

    pruned = _prune_orphaned_depths(depth_dir, expected)
    return DepthSyncReport(
        generated=generated,
        skipped=skipped,
        pruned=pruned,
        failed=failed,
    )


def _parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse CLI arguments for the depth cache sync entrypoint."""
    parser = argparse.ArgumentParser(
        description="Compute Apple Depth Pro 2 depth maps for archived photos."
    )
    parser.add_argument(
        "--photos", type=Path, required=True, help="Synced photo directory."
    )
    parser.add_argument(
        "--cache", type=Path, required=True, help="Gallery cache directory."
    )
    parser.add_argument(
        "--source-kind",
        choices=("raw", "clean"),
        default="raw",
        help="Compute depth maps from raw archived photos or clean plates.",
    )
    parser.add_argument(
        "--model",
        default=DEFAULT_MODEL_ID,
        help="Hugging Face Apple Depth Pro 2 model ID.",
    )
    parser.add_argument("--max-dim", type=int, default=DEPTH_MAX_DIM)
    parser.add_argument("--force", action="store_true")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """Run depth cache synchronization from the command line."""
    args = _parse_args(argv)
    report = sync_depth_cache(
        DepthSyncConfig(
            photos_dir=args.photos,
            cache_dir=args.cache,
            source_kind=args.source_kind,
            model_id=args.model,
            max_dim=args.max_dim,
            force=args.force,
        )
    )
    sys.stdout.write(
        f"Depth cache ready (generated={report.generated}, "
        f"skipped={report.skipped}, pruned={report.pruned}, "
        f"failed={report.failed})\n"
    )
    return 0 if report.failed == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
