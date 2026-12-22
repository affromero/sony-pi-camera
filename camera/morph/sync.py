"""Build per-pair cached video diffusion morph timelapses via Photo2Panning."""

from __future__ import annotations

import argparse
import hashlib
import itertools
import json
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Sequence
from pathlib import Path
from typing import Protocol

from pydantic import ConfigDict, Field, model_validator
from pydantic.dataclasses import dataclass

from camera.clean.sync import CLEAN_PHOTOS_DIRNAME, clean_photo_key
from camera.timelapse import (
    STREAM_DEFS,
    PhotoRecord,
    concat_escape,
    load_existing_manifest,
    scan_photos,
    stream_frames,
    write_manifest,
)

FLOW_MANIFEST_NAME = "flow-manifest.json"
FLOW_CLEAN_MANIFEST_NAME = "flow-clean-manifest.json"
MORPH_MANIFEST_NAME = FLOW_MANIFEST_NAME
MORPH_MANIFEST_VERSION = 1
PAIR_CACHE_DIRNAME = "flow-pairs"
PAIR_SPEC_VERSION = 1
VALID_SOURCE_KINDS: frozenset[str] = frozenset({"raw", "clean"})

DEFAULT_STREAMS: tuple[str, ...] = ("sun", "sunset", "sunrise", "all")
DEFAULT_MORPH_WIDTH = 1536
DEFAULT_MORPH_HEIGHT = 1024
DEFAULT_TRANSITION_FRAMES = 17
DEFAULT_MORPH_FPS = 24
DEFAULT_STEPS = 20
DEFAULT_REFINE_STEPS = 3
DEFAULT_SEED = 0
DEFAULT_CRF = 18
DEFAULT_MODEL_LABEL = "ltx-2.3"
DEFAULT_PIC2PANNING_BIN = "pic2panning"
DEFAULT_MORPH_PROMPT = (
    "Static tripod camera timelapse. Smooth, natural progression of light, "
    "clouds, shadows, and sky from the first frame to the last frame with "
    "no camera movement and no sudden cuts."
)
DEFAULT_MORPH_NEGATIVE_PROMPT = (
    "camera movement, pan, zoom, shake, cut, dissolve, flicker, distortion, "
    "extra objects, artifacts"
)
PAIR_TIMEOUT_SECONDS = 3600
STITCH_TIMEOUT_SECONDS = 600
FFMPEG_FRAME_COUNT = re.compile(r"^frame=\s*(\d+)$", re.MULTILINE)
MIN_STREAM_PHOTOS = 2
MIN_TRANSITION_FRAMES = 9
LTX_DIMENSION_MULTIPLE = 64
LTX_FRAME_MODULUS = 8
LTX_FRAME_REMAINDER = 1

STREAM_LABELS: dict[str, str] = dict(STREAM_DEFS)
ALL_STREAM_IDS: frozenset[str] = frozenset(STREAM_LABELS)


@dataclass(frozen=True, config=ConfigDict(extra="forbid"))
class MorphSyncConfig:
    """Configuration for syncing per-pair cached morph timelapse videos.

    Attributes:
        photos_dir: Directory containing archived camera photos.
        cache_dir: Gallery cache root storing ``morph-pairs/`` clips.
        output_dir: Timelapse directory receiving ``<id>-morph.mp4`` and
            ``morph-manifest.json``.
        streams: Ordered stream IDs to generate.
        width: Output video width (must be a positive multiple of 64).
        height: Output video height (must be a positive multiple of 64).
        transition_frames: Frames generated per photo pair (``8k + 1 >= 9``).
        fps: Playback frame rate for generated transitions and stitched MP4.
        steps: Stage-1 denoising steps for Photo2Panning LTX generation.
        refine_steps: Stage-2 refinement steps (1 to 3).
        seed: Deterministic inference seed.
        crf: FFmpeg H.264 CRF value for stitched output MP4s.
        prompt: Conditioning prompt describing the timelapse transition.
        negative_prompt: Negative conditioning prompt.
        model_label: Short model identifier written to ``morph-manifest.json``.
        pic2panning_bin: Path or command name for Photo2Panning CLI.
        ffmpeg_bin: Path or command name for FFmpeg.
        force: Regenerate cached pair clips and stitched videos.
    """

    photos_dir: Path
    cache_dir: Path
    output_dir: Path
    streams: tuple[str, ...] = DEFAULT_STREAMS
    source_kind: str = "raw"
    width: int = Field(default=DEFAULT_MORPH_WIDTH, ge=64)
    height: int = Field(default=DEFAULT_MORPH_HEIGHT, ge=64)
    transition_frames: int = Field(
        default=DEFAULT_TRANSITION_FRAMES, ge=MIN_TRANSITION_FRAMES
    )
    fps: int = Field(default=DEFAULT_MORPH_FPS, ge=1, le=60)
    steps: int = Field(default=DEFAULT_STEPS, ge=1)
    refine_steps: int = Field(default=DEFAULT_REFINE_STEPS, ge=1, le=3)
    seed: int = Field(default=DEFAULT_SEED, ge=0)
    crf: int = Field(default=DEFAULT_CRF, ge=0, le=51)
    prompt: str = DEFAULT_MORPH_PROMPT
    negative_prompt: str = DEFAULT_MORPH_NEGATIVE_PROMPT
    model_label: str = DEFAULT_MODEL_LABEL
    pic2panning_bin: str = DEFAULT_PIC2PANNING_BIN
    ffmpeg_bin: str = "ffmpeg"
    force: bool = False

    @model_validator(mode="after")
    def _validate_ltx_constraints(self) -> MorphSyncConfig:
        """Reject dimensions, frame counts, or stream IDs LTX cannot accept."""
        if (
            self.width % LTX_DIMENSION_MULTIPLE != 0
            or self.height % LTX_DIMENSION_MULTIPLE != 0
        ):
            msg = "Morph width and height must be multiples of 64."
            raise ValueError(msg)
        if self.transition_frames % LTX_FRAME_MODULUS != LTX_FRAME_REMAINDER:
            msg = "transition_frames must equal 8k + 1 (such as 9, 17, 25)."
            raise ValueError(msg)
        if not self.streams:
            msg = "At least one timelapse stream must be selected."
            raise ValueError(msg)
        invalid = [sid for sid in self.streams if sid not in ALL_STREAM_IDS]
        if invalid:
            msg = f"Unknown timelapse stream(s): {', '.join(invalid)}."
            raise ValueError(msg)
        if self.source_kind not in VALID_SOURCE_KINDS:
            msg = "source_kind must be 'raw' or 'clean'."
            raise ValueError(msg)
        return self


@dataclass(frozen=True, config=ConfigDict(extra="forbid"))
class MorphSyncReport:
    """Summary returned by :func:`sync_morph_timelapses`.

    Attributes:
        pairs_generated: Number of pair transition clips newly generated.
        pairs_cached: Number of cached pair transition clips reused.
        pairs_pruned: Number of orphaned cached pair clips deleted.
        streams_built: Number of stitched morph stream MP4s newly written.
        streams_skipped: Number of unchanged morph streams reused.
        failed_streams: Stream IDs that failed to build on this run.
    """

    pairs_generated: int
    pairs_cached: int
    pairs_pruned: int
    streams_built: int
    streams_skipped: int
    failed_streams: tuple[str, ...]


class PairRendererFn(Protocol):
    """Callable rendering one first-to-last-frame MP4 transition clip."""

    def __call__(
        self,
        first_frame: Path,
        last_frame: Path,
        output_mp4: Path,
        config: MorphSyncConfig,
        /,
    ) -> None:
        """Render ``first_frame -> last_frame`` MP4 into ``output_mp4``."""


def _generation_spec(config: MorphSyncConfig) -> dict[str, object]:
    """Return the hash-relevant transition generation parameters."""
    return {
        "specVersion": PAIR_SPEC_VERSION,
        "sourceKind": config.source_kind,
        "width": config.width,
        "height": config.height,
        "transitionFrames": config.transition_frames,
        "fps": config.fps,
        "steps": config.steps,
        "refineSteps": config.refine_steps,
        "seed": config.seed,
        "prompt": config.prompt,
        "negativePrompt": config.negative_prompt,
        "model": config.model_label,
    }


def _manifest_name(config: MorphSyncConfig) -> str:
    """Return the output manifest filename for the selected source kind."""
    return (
        FLOW_CLEAN_MANIFEST_NAME
        if config.source_kind == "clean"
        else FLOW_MANIFEST_NAME
    )


def _output_mp4_name(stream_id: str, config: MorphSyncConfig) -> str:
    """Return the output MP4 filename for ``stream_id`` and source kind."""
    suffix = "flow-clean" if config.source_kind == "clean" else "flow"
    return f"{stream_id}-{suffix}.mp4"


def _resolve_source_records(
    records: list[PhotoRecord], config: MorphSyncConfig
) -> list[PhotoRecord]:
    """Map records to clean cached JPEGs when ``source_kind == 'clean'``."""
    if config.source_kind == "raw":
        return records
    clean_dir = config.cache_dir / CLEAN_PHOTOS_DIRNAME
    resolved: list[PhotoRecord] = []
    for record in records:
        clean_path = clean_dir / clean_photo_key(record)
        try:
            info = clean_path.stat()
        except OSError:
            continue
        if info.st_size <= 0:
            continue
        resolved.append(
            PhotoRecord(
                rel_posix=record.rel_posix,
                path=clean_path,
                size=info.st_size,
                mtime_ns=record.mtime_ns,
                sort_key=record.sort_key,
                kind=record.kind,
            )
        )
    return resolved


def _file_mtime_ns(record: PhotoRecord) -> int:
    """Return the underlying file's mtime for cache invalidation."""
    try:
        return record.path.stat().st_mtime_ns
    except OSError:
        return record.mtime_ns


def pair_cache_key(
    first: PhotoRecord, second: PhotoRecord, config: MorphSyncConfig
) -> str:
    """Return a deterministic MP4 cache filename for a photo pair."""
    payload = {
        "first": [
            first.rel_posix,
            first.size,
            first.mtime_ns,
            _file_mtime_ns(first),
        ],
        "second": [
            second.rel_posix,
            second.size,
            second.mtime_ns,
            _file_mtime_ns(second),
        ],
        "spec": _generation_spec(config),
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest() + ".mp4"


def morph_stream_fingerprint(
    frames: Sequence[PhotoRecord], config: MorphSyncConfig
) -> str:
    """Return a deterministic fingerprint for a stitched morph stream."""
    payload = {
        "version": MORPH_MANIFEST_VERSION,
        "crf": config.crf,
        "spec": _generation_spec(config),
        "frames": [
            [f.rel_posix, f.size, f.mtime_ns, _file_mtime_ns(f)]
            for f in frames
        ],
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _render_pair_with_pic2panning(
    first_frame: Path,
    last_frame: Path,
    output_mp4: Path,
    config: MorphSyncConfig,
) -> None:
    """Invoke Photo2Panning ``generate-video`` to render one transition."""
    output_mp4.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=".tmp-morph-pair-", dir=output_mp4.parent
    ) as tmp_dir:
        tmp_root = Path(tmp_dir)
        tmp_mp4 = tmp_root / "pair.mp4"
        job_path = tmp_root / "job.json"
        job = {
            "kind": "generate-video",
            "first_frame": str(first_frame),
            "last_frame": str(last_frame),
            "output": str(tmp_mp4),
            "prompt": config.prompt,
            "negative_prompt": config.negative_prompt,
            "size": {"width": config.width, "height": config.height},
            "frames": config.transition_frames,
            "fps": config.fps,
            "seed": config.seed,
            "steps": config.steps,
            "refine_steps": config.refine_steps,
            "low_memory": True,
            "overwrite": True,
        }
        job_path.write_text(json.dumps(job, indent=2) + "\n", encoding="utf-8")
        cmd = [config.pic2panning_bin, "run", str(job_path)]
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            check=False,
            timeout=PAIR_TIMEOUT_SECONDS,
        )
        if result.returncode != 0:
            detail = (result.stderr or result.stdout).strip()
            msg = (
                f"pic2panning failed ({result.returncode}) for "
                f"{first_frame.name} -> {last_frame.name}: {detail}"
            )
            raise RuntimeError(msg)
        if not tmp_mp4.is_file() or tmp_mp4.stat().st_size == 0:
            msg = (
                f"pic2panning produced no output for "
                f"{first_frame.name} -> {last_frame.name}"
            )
            raise RuntimeError(msg)
        tmp_mp4.chmod(0o644)
        tmp_mp4.replace(output_mp4)


def stitch_morph_clips(
    clip_paths: Sequence[Path],
    target_mp4: Path,
    config: MorphSyncConfig,
) -> None:
    """Join pair clips in order while dropping duplicate boundary frames.

    FFmpeg reads the clips one after another from a list, so memory and open
    files stay flat as a timelapse grows. Frames beyond the expected total
    are kept, so the frame count shows when a clip is too long.
    """
    if not clip_paths:
        msg = "Cannot stitch an empty sequence of morph clips."
        raise ValueError(msg)
    target_mp4.parent.mkdir(parents=True, exist_ok=True)
    stride = config.transition_frames - 1
    source_frames = len(clip_paths) * config.transition_frames
    expected_frames = 1 + len(clip_paths) * stride
    with tempfile.TemporaryDirectory(
        prefix=".tmp-stitch-", dir=target_mp4.parent
    ) as tmp_dir:
        clip_list = Path(tmp_dir) / "clips.ffconcat"
        lines = ["ffconcat version 1.0"]
        lines.extend(
            f"file '{concat_escape(clip.resolve())}'" for clip in clip_paths
        )
        clip_list.write_text("\n".join(lines) + "\n", encoding="utf-8")
        tmp_mp4 = Path(tmp_dir) / "stitched.mp4"
        cmd = [
            config.ffmpeg_bin,
            "-y",
            "-v",
            "error",
            "-progress",
            "pipe:1",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(clip_list),
            "-vf",
            (
                f"select='eq(n,0)+gt(mod(n,{config.transition_frames}),0)"
                f"+gte(n,{source_frames})',setpts=N/({config.fps}*TB)"
            ),
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            str(config.crf),
            "-preset",
            "medium",
            "-g",
            str(stride),
            "-fps_mode",
            "cfr",
            "-r",
            str(config.fps),
            "-video_track_timescale",
            "60000",
            "-movflags",
            "+faststart",
            "-an",
            "-f",
            "mp4",
            str(tmp_mp4),
        ]
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            check=False,
            timeout=STITCH_TIMEOUT_SECONDS,
        )
        if result.returncode != 0:
            detail = result.stderr.strip()
            msg = f"ffmpeg morph stitch failed ({result.returncode}): {detail}"
            raise RuntimeError(msg)
        frame_counts = FFMPEG_FRAME_COUNT.findall(result.stdout)
        written_frames = int(frame_counts[-1]) if frame_counts else 0
        if written_frames != expected_frames:
            msg = (
                f"Stitched {written_frames} frames from {len(clip_paths)} "
                f"clips instead of {expected_frames}. Every clip must have "
                f"{config.transition_frames} frames. {result.stderr}"
            ).strip()
            raise RuntimeError(msg)
        tmp_mp4.chmod(0o644)
        tmp_mp4.replace(target_mp4)


def _is_cached_clip_ready(path: Path) -> bool:
    """Return True when ``path`` exists as a non-empty regular file."""
    try:
        return path.is_file() and path.stat().st_size > 0
    except OSError:
        return False


def _prune_orphaned_pairs(pairs_dir: Path, active_keys: set[str]) -> int:
    """Remove pair clips not referenced by any current stream."""
    pruned = 0
    for entry in pairs_dir.iterdir():
        if entry.name.startswith("."):
            continue
        if entry.is_file() and entry.name not in active_keys:
            entry.unlink(missing_ok=True)
            pruned += 1
    return pruned


def _write_morph_manifest(
    manifest_path: Path, entries_by_id: dict[str, dict[str, object]]
) -> None:
    """Publish ``morph-manifest.json`` in canonical ``STREAM_DEFS`` order."""
    ordered = [
        entries_by_id[stream_id]
        for stream_id, _ in STREAM_DEFS
        if stream_id in entries_by_id
    ]
    payload: dict[str, object] = {
        "updatedAt": int(time.time()) if ordered else None,
        "streams": ordered,
    }
    write_manifest(manifest_path, payload)


def _ensure_stream_pairs(
    frames: Sequence[PhotoRecord],
    pairs_dir: Path,
    config: MorphSyncConfig,
    renderer: PairRendererFn,
) -> tuple[list[Path], int, int]:
    """Ensure every consecutive pair clip exists in ``pairs_dir``."""
    clip_paths: list[Path] = []
    generated = 0
    cached = 0
    for first, second in itertools.pairwise(frames):
        key = pair_cache_key(first, second, config)
        clip_path = pairs_dir / key
        if not config.force and _is_cached_clip_ready(clip_path):
            cached += 1
        else:
            renderer(first.path, second.path, clip_path, config)
            generated += 1
        clip_paths.append(clip_path)
    return clip_paths, generated, cached


def _build_stream_entry(
    stream_id: str,
    frames: Sequence[PhotoRecord],
    target_mp4: Path,
    config: MorphSyncConfig,
    fingerprint: str,
) -> dict[str, object]:
    """Assemble the manifest metadata object for one morph stream."""
    stride = config.transition_frames - 1
    total_frames = 1 + (len(frames) - 1) * stride
    timestamps = [frame.mtime_ns // 1_000_000_000 for frame in frames]
    return {
        "id": stream_id,
        "label": STREAM_LABELS[stream_id],
        "photos": len(frames),
        "frames": total_frames,
        "transitionFrames": stride,
        "fps": config.fps,
        "width": config.width,
        "height": config.height,
        "duration": round(total_frames / config.fps, 3),
        "bytes": target_mp4.stat().st_size,
        "from": timestamps[0],
        "to": timestamps[-1],
        "timestamps": timestamps,
        "fingerprint": fingerprint,
        "model": config.model_label,
    }


def _collect_active_pair_keys(
    records: list[PhotoRecord], config: MorphSyncConfig
) -> set[str]:
    """Compute every pair cache key needed across all canonical streams."""
    keys: set[str] = set()
    for stream_id, _ in STREAM_DEFS:
        frames = stream_frames(records, stream_id)
        if len(frames) < MIN_STREAM_PHOTOS:
            continue
        for first, second in itertools.pairwise(frames):
            keys.add(pair_cache_key(first, second, config))
    return keys


def sync_morph_timelapses(
    config: MorphSyncConfig,
    *,
    pair_renderer: PairRendererFn | None = None,
) -> MorphSyncReport:
    """Build or update cached video-diffusion morph timelapses.

    Each stream is stitched and published to ``morph-manifest.json`` as soon
    as its consecutive photo pairs finish generating, so smaller streams
    become available in the viewer without waiting for larger ones.

    Args:
        config: Input/output paths, stream selection, and LTX/FFmpeg options.
        pair_renderer: Optional pair renderer override for tests; defaults to
            Photo2Panning's local LTX ``generate-video`` runner.

    Returns:
        A :class:`MorphSyncReport` summarizing generated/cached/pruned pairs
        and built/skipped/failed streams.
    """
    renderer = pair_renderer or _render_pair_with_pic2panning
    records = _resolve_source_records(scan_photos(config.photos_dir), config)
    pairs_dir = config.cache_dir / PAIR_CACHE_DIRNAME / config.source_kind
    pairs_dir.mkdir(parents=True, exist_ok=True)
    config.output_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = config.output_dir / _manifest_name(config)
    entries_by_id: dict[str, dict[str, object]] = dict(
        load_existing_manifest(manifest_path)
    )

    pairs_generated = 0
    pairs_cached = 0
    streams_built = 0
    streams_skipped = 0
    failed_streams: list[str] = []
    manifest_dirty = False

    for stream_id in dict.fromkeys(config.streams):
        frames = stream_frames(records, stream_id)
        target_mp4 = config.output_dir / _output_mp4_name(stream_id, config)
        if len(frames) < MIN_STREAM_PHOTOS:
            if target_mp4.exists() or stream_id in entries_by_id:
                target_mp4.unlink(missing_ok=True)
                entries_by_id.pop(stream_id, None)
                manifest_dirty = True
            continue

        fingerprint = morph_stream_fingerprint(frames, config)
        previous = entries_by_id.get(stream_id)
        if (
            not config.force
            and previous is not None
            and previous.get("fingerprint") == fingerprint
            and _is_cached_clip_ready(target_mp4)
        ):
            streams_skipped += 1
            continue

        try:
            clip_paths, generated, cached = _ensure_stream_pairs(
                frames, pairs_dir, config, renderer
            )
            pairs_generated += generated
            pairs_cached += cached
            stitch_morph_clips(clip_paths, target_mp4, config)
            entries_by_id[stream_id] = _build_stream_entry(
                stream_id, frames, target_mp4, config, fingerprint
            )
            _write_morph_manifest(manifest_path, entries_by_id)
            streams_built += 1
            manifest_dirty = False
        except (OSError, RuntimeError, ValueError) as exc:
            failed_streams.append(stream_id)
            sys.stderr.write(
                f"Morph timelapse failed for stream {stream_id}: {exc}\n"
            )

    if manifest_dirty or not manifest_path.is_file():
        _write_morph_manifest(manifest_path, entries_by_id)

    pairs_pruned = 0
    if not failed_streams and set(config.streams) == ALL_STREAM_IDS:
        active_keys = _collect_active_pair_keys(records, config)
        pairs_pruned = _prune_orphaned_pairs(pairs_dir, active_keys)

    return MorphSyncReport(
        pairs_generated=pairs_generated,
        pairs_cached=pairs_cached,
        pairs_pruned=pairs_pruned,
        streams_built=streams_built,
        streams_skipped=streams_skipped,
        failed_streams=tuple(failed_streams),
    )


def _parse_streams(raw: str) -> tuple[str, ...]:
    """Parse a comma-separated stream list into a deduplicated tuple."""
    parts = [part.strip() for part in raw.split(",") if part.strip()]
    return tuple(dict.fromkeys(parts))


def _parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse CLI arguments for the morph timelapse builder."""
    parser = argparse.ArgumentParser(
        description=(
            "Build per-pair cached video-diffusion morph timelapses using "
            "Photo2Panning."
        )
    )
    parser.add_argument(
        "--photos", type=Path, required=True, help="Synced photo directory."
    )
    parser.add_argument(
        "--cache", type=Path, required=True, help="Gallery cache directory."
    )
    parser.add_argument(
        "--output",
        type=Path,
        required=True,
        help="Timelapse output directory.",
    )
    parser.add_argument(
        "--streams",
        default=",".join(DEFAULT_STREAMS),
        help="Comma-separated stream IDs (default: sun,sunset,sunrise,all).",
    )
    parser.add_argument(
        "--source-kind",
        choices=("raw", "clean"),
        default="raw",
        help="Use original photos ('raw') or SAM-cleaned photos ('clean').",
    )
    parser.add_argument("--width", type=int, default=DEFAULT_MORPH_WIDTH)
    parser.add_argument("--height", type=int, default=DEFAULT_MORPH_HEIGHT)
    parser.add_argument(
        "--frames",
        type=int,
        default=DEFAULT_TRANSITION_FRAMES,
        help="Frames per transition clip (8k + 1, minimum 9).",
    )
    parser.add_argument("--fps", type=int, default=DEFAULT_MORPH_FPS)
    parser.add_argument("--steps", type=int, default=DEFAULT_STEPS)
    parser.add_argument(
        "--refine-steps", type=int, default=DEFAULT_REFINE_STEPS
    )
    parser.add_argument("--seed", type=int, default=DEFAULT_SEED)
    parser.add_argument("--crf", type=int, default=DEFAULT_CRF)
    parser.add_argument("--prompt", default=DEFAULT_MORPH_PROMPT)
    parser.add_argument(
        "--negative-prompt", default=DEFAULT_MORPH_NEGATIVE_PROMPT
    )
    parser.add_argument("--model-label", default=DEFAULT_MODEL_LABEL)
    parser.add_argument("--pic2panning", default=DEFAULT_PIC2PANNING_BIN)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--force", action="store_true")
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    """Run morph timelapse synchronization from the command line."""
    args = _parse_args(argv)
    report = sync_morph_timelapses(
        MorphSyncConfig(
            photos_dir=args.photos,
            cache_dir=args.cache,
            output_dir=args.output,
            streams=_parse_streams(args.streams),
            source_kind=args.source_kind,
            width=args.width,
            height=args.height,
            transition_frames=args.frames,
            fps=args.fps,
            steps=args.steps,
            refine_steps=args.refine_steps,
            seed=args.seed,
            crf=args.crf,
            prompt=args.prompt,
            negative_prompt=args.negative_prompt,
            model_label=args.model_label,
            pic2panning_bin=args.pic2panning,
            ffmpeg_bin=args.ffmpeg,
            force=args.force,
        )
    )
    sys.stdout.write(
        "Morph timelapse ready "
        f"(pairs_generated={report.pairs_generated}, "
        f"pairs_cached={report.pairs_cached}, "
        f"pairs_pruned={report.pairs_pruned}, "
        f"streams_built={report.streams_built}, "
        f"streams_skipped={report.streams_skipped}, "
        f"failed={len(report.failed_streams)})\n"
    )
    return 0 if not report.failed_streams else 1


if __name__ == "__main__":
    raise SystemExit(main())
