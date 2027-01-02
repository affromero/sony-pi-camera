#!/usr/bin/env python3
"""Build daily overwritten timelapses and disk-cached gallery previews."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

SCHEDULED_RE = re.compile(
    r"^(?P<date>\d{8})-(?P<time>\d{6})-[0-9a-f]{8}-"
    r"(?P<kind>scheduled|sunrise|sunset|sun|fixed)(?:-framed(?:-\d+){0,3})?"
    r"\.(?:jpe?g|png|webp)$",
    re.IGNORECASE,
)
IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}
STREAM_DEFS: tuple[tuple[str, str], ...] = (
    ("sunrise", "Sunrise"),
    ("sunset", "Sunset"),
    ("sun", "Sun angle"),
    ("all", "All scheduled"),
)
THUMB_MAX_DIM = 360
THUMB_QUALITY = 74
THUMB_SPEC = f"{THUMB_MAX_DIM}x{THUMB_QUALITY}"
DISPLAY_MAX_DIM = 2048
DISPLAY_QUALITY = 86
WEB_PLAYBACK_MAX_DIM = 2048
WEB_PLAYBACK_H264_LEVEL = "5.0"
POSTER_MAX_DIM = 1280
POSTER_QUALITY = 84
MANIFEST_VERSION = 3
DEFAULT_FALLBACK_WIDTH = 1920
DEFAULT_FALLBACK_HEIGHT = 1280
FULL_RES_FRAME_QUALITY = 95
# x264 holds several full-size frames per thread, and defaults to more threads
# than the machine has cores.
ENCODER_THREADS = 4
ROTATED_EXIF_ORIENTATIONS = {5, 6, 7, 8}


@dataclass(frozen=True)
class PhotoRecord:
    rel_posix: str
    path: Path
    size: int
    mtime_ns: int
    sort_key: tuple[str, str, str]
    kind: str | None


def cache_key(rel_posix: str) -> str:
    return hashlib.sha256(rel_posix.encode("utf-8")).hexdigest() + ".jpg"


def scan_photos(photos_dir: Path) -> list[PhotoRecord]:
    if not photos_dir.is_dir():
        return []
    root = photos_dir.resolve()
    records: list[PhotoRecord] = []
    for directory, children, names, fd in os.fwalk(
        root, follow_symlinks=False
    ):
        children[:] = sorted(c for c in children if not c.startswith("."))
        rel_dir = os.path.relpath(directory, root)
        prefix = "" if rel_dir == "." else rel_dir.replace(os.sep, "/") + "/"
        for name in sorted(names):
            if name.startswith("."):
                continue
            try:
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if not os.path.isfile(os.path.join(directory, name)):
                continue
            path = Path(directory) / name
            if path.is_symlink():
                continue
            rel_posix = prefix + name
            match = SCHEDULED_RE.fullmatch(name)
            if match:
                sort_key = (
                    match.group("date"),
                    match.group("time"),
                    rel_posix,
                )
                kind: str | None = match.group("kind").lower()
            else:
                sort_key = ("", "", rel_posix)
                kind = None
            records.append(
                PhotoRecord(
                    rel_posix=rel_posix,
                    path=path,
                    size=info.st_size,
                    mtime_ns=info.st_mtime_ns,
                    sort_key=sort_key,
                    kind=kind,
                )
            )
    return records


def render_jpeg(
    source: Path, target: Path, max_dim: int, quality: int
) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(source) as raw:
        image = ImageOps.exif_transpose(raw)
        if image.mode != "RGB":
            image = image.convert("RGB")
        image.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
        fd, tmp_name = tempfile.mkstemp(
            prefix=".tmp-", suffix=".jpg", dir=target.parent
        )
        tmp_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as stream:
                image.save(
                    stream,
                    "JPEG",
                    quality=quality,
                    optimize=True,
                    progressive=True,
                )
            os.chmod(tmp_path, 0o644)
            tmp_path.replace(target)
        finally:
            tmp_path.unlink(missing_ok=True)


def ensure_cached_image(
    source: Path,
    target: Path,
    max_dim: int,
    quality: int,
    *,
    force: bool = False,
) -> bool:
    src_stat = source.stat()
    if not force:
        try:
            dst_stat = target.stat()
            if (
                dst_stat.st_size > 0
                and dst_stat.st_mtime_ns >= src_stat.st_mtime_ns
            ):
                return False
        except FileNotFoundError:
            pass
    render_jpeg(source, target, max_dim, quality)
    return True


def sync_cache(records: list[PhotoRecord], cache_dir: Path) -> dict[str, Path]:
    thumbs_dir = cache_dir / "thumbs"
    display_dir = cache_dir / "display"
    thumbs_dir.mkdir(parents=True, exist_ok=True)
    display_dir.mkdir(parents=True, exist_ok=True)
    spec_path = thumbs_dir / ".spec"
    try:
        force_thumbs = spec_path.read_text(encoding="utf-8").strip() != (
            THUMB_SPEC
        )
    except OSError:
        force_thumbs = True
    expected: set[str] = set()
    display_map: dict[str, Path] = {}
    for record in records:
        if record.path.suffix.lower() not in IMAGE_SUFFIXES:
            continue
        key = cache_key(record.rel_posix)
        expected.add(key)
        thumb_path = thumbs_dir / key
        display_path = display_dir / key
        try:
            ensure_cached_image(
                record.path,
                thumb_path,
                THUMB_MAX_DIM,
                THUMB_QUALITY,
                force=force_thumbs,
            )
            ensure_cached_image(
                record.path, display_path, DISPLAY_MAX_DIM, DISPLAY_QUALITY
            )
            display_map[record.rel_posix] = display_path
        except OSError as exc:
            print(
                f"Skipping unreadable image {record.rel_posix}: {exc}",
                file=sys.stderr,
            )
    if force_thumbs:
        spec_path.write_text(THUMB_SPEC + "\n", encoding="utf-8")
    for folder in (thumbs_dir, display_dir):
        for entry in folder.iterdir():
            if entry.name.startswith("."):
                continue
            if entry.is_file() and entry.name not in expected:
                entry.unlink(missing_ok=True)
    return display_map


def stream_frames(
    records: list[PhotoRecord], stream_id: str
) -> list[PhotoRecord]:
    scheduled = [
        record
        for record in records
        if record.kind is not None
        and record.path.suffix.lower() in IMAGE_SUFFIXES
    ]
    if stream_id in ("sunrise", "sunset", "sun"):
        selected = [r for r in scheduled if r.kind == stream_id]
    elif stream_id == "all":
        selected = scheduled
    else:
        raise ValueError(f"Unknown timelapse stream: {stream_id}")
    return sorted(selected, key=lambda r: r.sort_key)


def stream_fingerprint(
    frames: list[PhotoRecord],
    *,
    fps: int,
    width: int,
    height: int,
    crf: int,
) -> str:
    payload = {
        "version": MANIFEST_VERSION,
        "fps": fps,
        "width": width,
        "height": height,
        "crf": crf,
        "frames": [[f.rel_posix, f.size, f.mtime_ns] for f in frames],
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def concat_escape(path: Path) -> str:
    return str(path).replace("'", "'\\''")


def web_playback_dimensions(
    width: int, height: int, max_dim: int = WEB_PLAYBACK_MAX_DIM
) -> tuple[int, int] | None:
    """Return even browser-safe playback dimensions if source exceeds cap."""
    if max(width, height) <= max_dim:
        return None
    scale = max_dim / max(width, height)
    web_w = max(2, int(round(width * scale / 2)) * 2)
    web_h = max(2, int(round(height * scale / 2)) * 2)
    return (web_w, web_h)


def _web_safe_vf(width: int, height: int) -> str:
    return (
        f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
        f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,"
        "format=rgb24,scale=out_color_matrix=bt709:out_range=tv,"
        "format=yuv420p"
    )


def encode_video(
    frame_paths: list[Path],
    target_mp4: Path,
    *,
    fps: int,
    width: int,
    height: int,
    crf: int,
    ffmpeg_bin: str,
    web_safe: bool = False,
) -> None:
    if not frame_paths:
        raise ValueError("Cannot encode an empty timelapse.")
    target_mp4.parent.mkdir(parents=True, exist_ok=True)
    frame_duration = 1.0 / fps
    with tempfile.TemporaryDirectory(
        prefix=".tmp-timelapse-", dir=target_mp4.parent
    ) as tmp_dir:
        concat_file = Path(tmp_dir) / "frames.ffconcat"
        lines = ["ffconcat version 1.0"]
        for frame in frame_paths:
            lines.append(f"file '{concat_escape(frame)}'")
            lines.append(f"duration {frame_duration:.6f}")
        # Repeat the last frame so ffmpeg's concat demuxer preserves its
        # duration instead of dropping it on the final timestamp.
        lines.append(f"file '{concat_escape(frame_paths[-1])}'")
        concat_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

        tmp_mp4 = (
            target_mp4.parent / f".tmp-{target_mp4.stem}-{os.getpid()}.mp4"
        )
        vf = (
            _web_safe_vf(width, height)
            if web_safe
            else (
                f"scale={width}:{height}:force_original_aspect_ratio=decrease,"
                f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1"
            )
        )
        cmd = [
            ffmpeg_bin,
            "-y",
            "-v",
            "error",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
            str(concat_file),
            "-vf",
            vf,
            "-c:v",
            "libx264",
            "-threads",
            str(ENCODER_THREADS),
            "-pix_fmt",
            "yuv420p",
        ]
        if web_safe:
            cmd.extend(
                [
                    "-profile:v",
                    "high",
                    "-level:v",
                    WEB_PLAYBACK_H264_LEVEL,
                    "-color_range",
                    "tv",
                    "-colorspace",
                    "bt709",
                    "-color_primaries",
                    "bt709",
                    "-color_trc",
                    "bt709",
                ]
            )
        cmd.extend(
            [
                "-crf",
                str(crf),
                "-preset",
                "medium",
                "-g",
                "1",
                "-bf",
                "0",
                "-frames:v",
                str(len(frame_paths)),
                "-fps_mode",
                "cfr",
                "-r",
                str(fps),
                "-video_track_timescale",
                "60000",
                "-movflags",
                "+faststart",
                "-an",
                "-f",
                "mp4",
                str(tmp_mp4),
            ]
        )
        try:
            result = subprocess.run(
                cmd, capture_output=True, text=True, check=False, timeout=600
            )
            if result.returncode != 0:
                message = (result.stderr or result.stdout).strip()
                raise RuntimeError(
                    f"ffmpeg failed ({result.returncode}): {message}"
                )
            os.chmod(tmp_mp4, 0o644)
            tmp_mp4.replace(target_mp4)
        finally:
            tmp_mp4.unlink(missing_ok=True)


def transcode_web_playback(
    source_mp4: Path,
    target_web_mp4: Path,
    *,
    fps: int,
    width: int,
    height: int,
    crf: int = 20,
    ffmpeg_bin: str = "ffmpeg",
) -> None:
    """Transcode a full-res MP4 into a browser-safe H.264 playback copy."""
    target_web_mp4.parent.mkdir(parents=True, exist_ok=True)
    tmp_mp4 = (
        target_web_mp4.parent / f".tmp-{target_web_mp4.stem}-{os.getpid()}.mp4"
    )
    cmd = [
        ffmpeg_bin,
        "-y",
        "-v",
        "error",
        "-i",
        str(source_mp4),
        "-vf",
        _web_safe_vf(width, height),
        "-c:v",
        "libx264",
        "-profile:v",
        "high",
        "-level:v",
        WEB_PLAYBACK_H264_LEVEL,
        "-threads",
        str(ENCODER_THREADS),
        "-pix_fmt",
        "yuv420p",
        "-color_range",
        "tv",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-crf",
        str(crf),
        "-preset",
        "medium",
        "-g",
        "1",
        "-bf",
        "0",
        "-fps_mode",
        "cfr",
        "-r",
        str(fps),
        "-video_track_timescale",
        "60000",
        "-movflags",
        "+faststart",
        "-an",
        "-f",
        "mp4",
        str(tmp_mp4),
    ]
    try:
        result = subprocess.run(
            cmd, capture_output=True, text=True, check=False, timeout=600
        )
        if result.returncode != 0:
            message = (result.stderr or result.stdout).strip()
            raise RuntimeError(
                f"ffmpeg failed ({result.returncode}): {message}"
            )
        os.chmod(tmp_mp4, 0o644)
        tmp_mp4.replace(target_web_mp4)
    finally:
        tmp_mp4.unlink(missing_ok=True)


def load_existing_manifest(manifest_path: Path) -> dict[str, dict[str, Any]]:
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (FileNotFoundError, OSError, json.JSONDecodeError):
        return {}
    streams = data.get("streams") if isinstance(data, dict) else None
    if not isinstance(streams, list):
        return {}
    by_id: dict[str, dict[str, Any]] = {}
    for item in streams:
        if isinstance(item, dict) and isinstance(item.get("id"), str):
            by_id[item["id"]] = item
    return by_id


def write_manifest(manifest_path: Path, payload: dict[str, Any]) -> None:
    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".tmp-manifest-", suffix=".json", dir=manifest_path.parent
    )
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(payload, stream, indent=2)
            stream.write("\n")
        os.chmod(tmp_path, 0o644)
        tmp_path.replace(manifest_path)
    finally:
        tmp_path.unlink(missing_ok=True)


def _exif_orientation(image: Image.Image) -> int:
    try:
        exif = image.getexif()
    except Exception:
        return 1
    value = exif.get(274, 1)
    return value if isinstance(value, int) else 1


def _oriented_dimensions(path: Path) -> tuple[int, int] | None:
    try:
        with Image.open(path) as image:
            w, h = image.size
            if _exif_orientation(image) in ROTATED_EXIF_ORIENTATIONS:
                w, h = h, w
            return (max(2, w - (w % 2)), max(2, h - (h % 2)))
    except OSError:
        return None


def _resolve_target_dimensions(
    frames: list[PhotoRecord],
    width: int | None,
    height: int | None,
) -> tuple[int, int]:
    if width and width > 0 and height and height > 0:
        return (max(2, width - (width % 2)), max(2, height - (height % 2)))
    best: tuple[int, int] | None = None
    for frame in frames:
        dims = _oriented_dimensions(frame.path)
        if dims is None:
            continue
        if best is None or (dims[0] * dims[1]) > (best[0] * best[1]):
            best = dims
    return best or (DEFAULT_FALLBACK_WIDTH, DEFAULT_FALLBACK_HEIGHT)


def _prepare_timelapse_frame(
    frame: PhotoRecord,
    *,
    display_map: dict[str, Path],
    fallback_root: Path,
    target_width: int,
    target_height: int,
) -> Path:
    max_target = max(target_width, target_height)
    if max_target <= DISPLAY_MAX_DIM:
        cached = display_map.get(frame.rel_posix)
        if cached is not None and cached.is_file():
            return cached
        rendered = fallback_root / cache_key(frame.rel_posix)
        if not rendered.is_file():
            render_jpeg(frame.path, rendered, max_target, DISPLAY_QUALITY)
        return rendered
    with Image.open(frame.path) as raw:
        orientation = _exif_orientation(raw)
    if orientation == 1:
        return frame.path
    rendered = fallback_root / cache_key(frame.rel_posix)
    if not rendered.is_file():
        render_jpeg(frame.path, rendered, max_target, FULL_RES_FRAME_QUALITY)
    return rendered


def build_timelapses(
    photos_dir: Path,
    output_dir: Path,
    *,
    cache_dir: Path | None = None,
    fps: int = 4,
    width: int | None = None,
    height: int | None = None,
    crf: int = 20,
    force: bool = False,
    ffmpeg_bin: str = "ffmpeg",
) -> dict[str, Any]:
    if fps < 1 or fps > 60:
        raise ValueError("fps must be between 1 and 60")
    records = scan_photos(photos_dir)
    display_map = (
        sync_cache(records, cache_dir) if cache_dir is not None else {}
    )
    output_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = output_dir / "manifest.json"
    existing = {} if force else load_existing_manifest(manifest_path)
    streams_out: list[dict[str, Any]] = []
    changed = False

    with tempfile.TemporaryDirectory(
        prefix=".tmp-frames-", dir=output_dir
    ) as fallback_dir:
        fallback_root = Path(fallback_dir)
        for stream_id, label in STREAM_DEFS:
            frames = stream_frames(records, stream_id)
            target_mp4 = output_dir / f"{stream_id}.mp4"
            target_web_mp4 = output_dir / f"{stream_id}-web.mp4"
            target_poster = output_dir / f"{stream_id}.jpg"
            if len(frames) < 2:
                if (
                    target_mp4.exists()
                    or target_web_mp4.exists()
                    or target_poster.exists()
                ):
                    changed = True
                target_mp4.unlink(missing_ok=True)
                target_web_mp4.unlink(missing_ok=True)
                target_poster.unlink(missing_ok=True)
                continue

            target_width, target_height = _resolve_target_dimensions(
                frames, width, height
            )
            web_dims = web_playback_dimensions(target_width, target_height)
            fingerprint = stream_fingerprint(
                frames,
                fps=fps,
                width=target_width,
                height=target_height,
                crf=crf,
            )
            previous = existing.get(stream_id)
            if (
                previous
                and previous.get("fingerprint") == fingerprint
                and target_mp4.is_file()
                and target_poster.is_file()
            ):
                if web_dims is not None and not target_web_mp4.is_file():
                    web_paths: list[Path] = []
                    for frame in frames:
                        try:
                            web_paths.append(
                                _prepare_timelapse_frame(
                                    frame,
                                    display_map=display_map,
                                    fallback_root=fallback_root,
                                    target_width=web_dims[0],
                                    target_height=web_dims[1],
                                )
                            )
                        except OSError:
                            continue
                    if len(web_paths) >= 2:
                        encode_video(
                            web_paths,
                            target_web_mp4,
                            fps=fps,
                            width=web_dims[0],
                            height=web_dims[1],
                            crf=crf,
                            ffmpeg_bin=ffmpeg_bin,
                            web_safe=True,
                        )
                elif web_dims is None:
                    target_web_mp4.unlink(missing_ok=True)
                streams_out.append(previous)
                continue

            frame_paths: list[Path] = []
            valid_frames: list[PhotoRecord] = []
            for frame in frames:
                try:
                    prepared = _prepare_timelapse_frame(
                        frame,
                        display_map=display_map,
                        fallback_root=fallback_root,
                        target_width=target_width,
                        target_height=target_height,
                    )
                    frame_paths.append(prepared)
                    valid_frames.append(frame)
                except OSError as exc:
                    print(
                        f"Skipping unreadable frame {frame.rel_posix}: {exc}",
                        file=sys.stderr,
                    )

            if len(valid_frames) < 2:
                target_mp4.unlink(missing_ok=True)
                target_web_mp4.unlink(missing_ok=True)
                target_poster.unlink(missing_ok=True)
                continue

            encode_video(
                frame_paths,
                target_mp4,
                fps=fps,
                width=target_width,
                height=target_height,
                crf=crf,
                ffmpeg_bin=ffmpeg_bin,
            )
            if web_dims is not None:
                web_paths = [
                    _prepare_timelapse_frame(
                        frame,
                        display_map=display_map,
                        fallback_root=fallback_root,
                        target_width=web_dims[0],
                        target_height=web_dims[1],
                    )
                    for frame in valid_frames
                ]
                encode_video(
                    web_paths,
                    target_web_mp4,
                    fps=fps,
                    width=web_dims[0],
                    height=web_dims[1],
                    crf=crf,
                    ffmpeg_bin=ffmpeg_bin,
                    web_safe=True,
                )
            else:
                target_web_mp4.unlink(missing_ok=True)
            render_jpeg(
                frame_paths[0],
                target_poster,
                POSTER_MAX_DIM,
                POSTER_QUALITY,
            )
            timestamps = [f.mtime_ns // 1_000_000_000 for f in valid_frames]
            streams_out.append(
                {
                    "id": stream_id,
                    "label": label,
                    "frames": len(valid_frames),
                    "fps": fps,
                    "width": target_width,
                    "height": target_height,
                    "duration": round(len(valid_frames) / fps, 3),
                    "bytes": target_mp4.stat().st_size,
                    "from": timestamps[0],
                    "to": timestamps[-1],
                    "timestamps": timestamps,
                    "fingerprint": fingerprint,
                }
            )
            changed = True

    updated_at = int(time.time())
    if not changed and manifest_path.is_file():
        try:
            current = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(current, dict) and isinstance(
                current.get("updatedAt"), int
            ):
                return current
        except (OSError, json.JSONDecodeError):
            pass

    manifest: dict[str, Any] = {
        "updatedAt": updated_at if streams_out else None,
        "streams": streams_out,
    }
    write_manifest(manifest_path, manifest)
    return manifest


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Build overwritten daily timelapses and image caches."
    )
    parser.add_argument(
        "--render-cache",
        nargs=3,
        metavar=("SOURCE", "TARGET", "MAX_DIM"),
        help="Render a single EXIF-oriented JPEG cache entry and exit.",
    )
    parser.add_argument("--photos", type=Path, help="Synced photo directory.")
    parser.add_argument(
        "--output", type=Path, help="Timelapse output directory."
    )
    parser.add_argument(
        "--cache", type=Path, help="Optional thumbnail/display cache dir."
    )
    parser.add_argument("--fps", type=int, default=4)
    parser.add_argument(
        "--width",
        type=int,
        default=0,
        help="Target width (0 matches native photo width).",
    )
    parser.add_argument(
        "--height",
        type=int,
        default=0,
        help="Target height (0 matches native photo height).",
    )
    parser.add_argument("--crf", type=int, default=20)
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--force", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.render_cache:
        src, dst, max_dim = args.render_cache
        dim = int(max_dim)
        quality = THUMB_QUALITY if dim <= THUMB_MAX_DIM else DISPLAY_QUALITY
        render_jpeg(Path(src), Path(dst), dim, quality)
        return 0
    if not args.photos or not args.output:
        print(
            "Provide --photos and --output (or --render-cache).",
            file=sys.stderr,
        )
        return 2
    manifest = build_timelapses(
        args.photos,
        args.output,
        cache_dir=args.cache,
        fps=args.fps,
        width=args.width or None,
        height=args.height or None,
        crf=args.crf,
        force=args.force,
        ffmpeg_bin=args.ffmpeg,
    )
    summary = ", ".join(
        f"{item['id']}={item['frames']}f" for item in manifest["streams"]
    )
    print(f"Timelapse ready ({summary or 'no streams'})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
