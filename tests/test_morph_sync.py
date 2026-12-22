"""Behavioral tests for cached video-diffusion morph timelapse generation."""

from __future__ import annotations

import json
import os
import resource
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from PIL import Image
from pydantic import ValidationError

from camera.clean.sync import CLEAN_PHOTOS_DIRNAME, clean_photo_key
from camera.morph.sync import (
    FLOW_CLEAN_MANIFEST_NAME,
    FLOW_MANIFEST_NAME,
    PAIR_CACHE_DIRNAME,
    MorphSyncConfig,
    main,
    stitch_morph_clips,
    sync_morph_timelapses,
)
from camera.timelapse import scan_photos


def _make_jpeg(path: Path, color: tuple[int, int, int]) -> None:
    """Create a small JPEG still on disk."""
    Image.new("RGB", (192, 128), color).save(path, "JPEG")


def _make_solid_mp4(output: Path, cfg: MorphSyncConfig, color: str) -> None:
    """Create a real synthetic H.264 MP4 clip via FFmpeg."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        msg = "ffmpeg is required for morph sync tests"
        raise unittest.SkipTest(msg)
    duration = cfg.transition_frames / cfg.fps
    cmd = [
        ffmpeg,
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        (
            f"color=c={color}:s={cfg.width}x{cfg.height}"
            f":r={cfg.fps}:d={duration:.6f}"
        ),
        "-frames:v",
        str(cfg.transition_frames),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-an",
        str(output),
    ]
    subprocess.run(cmd, check=True)


def _make_ramp_mp4(output: Path, first_level: int, frames: int) -> None:
    """Create a clip whose gray level rises by 8 on every frame."""
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        msg = "ffmpeg is required for morph sync tests"
        raise unittest.SkipTest(msg)
    cmd = [
        ffmpeg,
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"nullsrc=s=64x64:r=24,geq=lum='{first_level}+8*N':cb=128:cr=128",
        "-frames:v",
        str(frames),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-an",
        str(output),
    ]
    subprocess.run(cmd, check=True)


def _gray_levels(path: Path) -> list[int]:
    """Return the gray level of every decoded frame, as a multiple of 8."""
    result = subprocess.run(
        [
            shutil.which("ffmpeg") or "ffmpeg",
            "-v",
            "error",
            "-i",
            str(path),
            "-vf",
            "extractplanes=y,scale=1:1:flags=area",
            "-f",
            "rawvideo",
            "-",
        ],
        capture_output=True,
        check=True,
    )
    return [round(level / 8) * 8 for level in result.stdout]


def _stitch_config(root: Path) -> MorphSyncConfig:
    """Return settings for stitching small nine-frame clips in ``root``."""
    return MorphSyncConfig(
        photos_dir=root / "photos",
        cache_dir=root / "cache",
        output_dir=root / "timelapse",
        width=64,
        height=64,
        transition_frames=9,
        fps=24,
    )


def _probe_video(path: Path) -> tuple[int, int, int]:
    """Return ``(width, height, nb_frames)`` for a real MP4 via ffprobe."""
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        msg = "ffprobe is required for morph sync tests"
        raise unittest.SkipTest(msg)
    result = subprocess.run(
        [
            ffprobe,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-count_frames",
            "-show_entries",
            "stream=width,height,nb_read_frames",
            "-of",
            "json",
            str(path),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    stream = json.loads(result.stdout)["streams"][0]
    return (
        int(stream["width"]),
        int(stream["height"]),
        int(stream["nb_read_frames"]),
    )


class MorphSyncTest(unittest.TestCase):
    """Verify per-pair caching, stitching, validation, and error handling."""

    def test_rejects_invalid_ltx_dimensions_frames_and_streams(self) -> None:
        """LTX geometry, 8k+1 frame counts, and stream IDs are validated."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(ValidationError):
                MorphSyncConfig(
                    photos_dir=root / "p",
                    cache_dir=root / "c",
                    output_dir=root / "o",
                    width=700,
                    height=512,
                )
            with self.assertRaises(ValidationError):
                MorphSyncConfig(
                    photos_dir=root / "p",
                    cache_dir=root / "c",
                    output_dir=root / "o",
                    transition_frames=16,
                )
            with self.assertRaises(ValidationError):
                MorphSyncConfig(
                    photos_dir=root / "p",
                    cache_dir=root / "c",
                    output_dir=root / "o",
                    streams=("unknown",),
                )

    def test_caches_pairs_across_streams_stitches_and_prunes_orphans(
        self,
    ) -> None:
        """Shared pairs reuse cache, frames deduplicate, and orphans prune."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            output = root / "timelapse"
            photos.mkdir()

            photo_specs = [
                (
                    "20261216-134848-aaaa1111-sun.jpg",
                    1797428936,
                    (40, 80, 120),
                ),
                (
                    "20261216-214338-bbbb2222-sun.jpg",
                    1797457426,
                    (90, 60, 110),
                ),
                (
                    "20261217-134930-cccc3333-sun.jpg",
                    1797515378,
                    (130, 90, 50),
                ),
            ]
            for name, ts, color in photo_specs:
                target = photos / name
                _make_jpeg(target, color)
                os.utime(target, (ts, ts))

            orphan = cache / PAIR_CACHE_DIRNAME / "raw" / "stale-orphan.mp4"
            orphan.parent.mkdir(parents=True)
            orphan.write_bytes(b"stale")

            rendered_pairs: list[tuple[str, str]] = []
            colors = ["red", "green", "blue", "yellow"]

            def fake_renderer(
                first: Path,
                second: Path,
                out: Path,
                cfg: MorphSyncConfig,
            ) -> None:
                idx = len(rendered_pairs)
                rendered_pairs.append((first.name, second.name))
                _make_solid_mp4(out, cfg, colors[idx % len(colors)])

            config = MorphSyncConfig(
                photos_dir=photos,
                cache_dir=cache,
                output_dir=output,
                width=128,
                height=128,
                transition_frames=9,
                fps=24,
            )
            report = sync_morph_timelapses(config, pair_renderer=fake_renderer)

            # Both 'sun' and 'all' share the exact same 2 consecutive pairs,
            # so only 2 pair renders execute total and 'all' hits cache.
            self.assertEqual(report.pairs_generated, 2)
            self.assertEqual(report.pairs_cached, 2)
            self.assertEqual(report.pairs_pruned, 1)
            self.assertEqual(report.streams_built, 2)
            self.assertEqual(report.streams_skipped, 0)
            self.assertEqual(report.failed_streams, ())
            self.assertFalse(orphan.exists())

            manifest = json.loads(
                (output / FLOW_MANIFEST_NAME).read_text(encoding="utf-8")
            )
            self.assertEqual(
                [item["id"] for item in manifest["streams"]], ["sun", "all"]
            )
            sun_entry = manifest["streams"][0]
            self.assertEqual(sun_entry["photos"], 3)
            self.assertEqual(sun_entry["transitionFrames"], 8)
            # 1 + 2 * (9 - 1) = 17 deduplicated frames.
            self.assertEqual(sun_entry["frames"], 17)
            self.assertEqual(sun_entry["width"], 128)
            self.assertEqual(sun_entry["height"], 128)
            self.assertEqual(
                _probe_video(output / "sun-flow.mp4"), (128, 128, 17)
            )
            self.assertEqual(
                _probe_video(output / "all-flow.mp4"), (128, 128, 17)
            )

            # Second run with unchanged photos skips all work.
            second_report = sync_morph_timelapses(
                config, pair_renderer=fake_renderer
            )
            self.assertEqual(second_report.pairs_generated, 0)
            self.assertEqual(second_report.streams_built, 0)
            self.assertEqual(second_report.streams_skipped, 2)

            # Adding one new photo generates only the 1 new transition pair.
            fourth = photos / "20261217-214357-dddd4444-sun.jpg"
            _make_jpeg(fourth, (200, 140, 80))
            os.utime(fourth, (1797543845, 1797543845))
            third_report = sync_morph_timelapses(
                config, pair_renderer=fake_renderer
            )
            self.assertEqual(third_report.pairs_generated, 1)
            self.assertEqual(len(rendered_pairs), 3)
            # 1 + 3 * (9 - 1) = 25 deduplicated frames.
            self.assertEqual(
                _probe_video(output / "sun-flow.mp4"), (128, 128, 25)
            )

    def test_stitch_plays_clips_in_order_without_repeated_boundaries(
        self,
    ) -> None:
        """Every frame plays once, in order, whatever the clip's filename."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            clips = [root / "z's first clip.mp4", root / "a second clip.mp4"]
            _make_ramp_mp4(clips[0], 24, 9)
            _make_ramp_mp4(clips[1], 88, 9)
            target = root / "timelapse" / "sun-flow.mp4"

            stitch_morph_clips(clips, target, _stitch_config(root))

            # The second clip starts on the first clip's last frame, 88.
            self.assertEqual(_gray_levels(target), list(range(24, 160, 8)))
            self.assertEqual(list(target.parent.iterdir()), [target])

    def test_stitch_keeps_the_previous_video_when_a_clip_is_unusable(
        self,
    ) -> None:
        """A missing or uneven clip would shift every later cut."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            full, short, long = (
                root / name for name in ("full.mp4", "short.mp4", "long.mp4")
            )
            _make_ramp_mp4(full, 88, 9)
            _make_ramp_mp4(short, 24, 8)
            _make_ramp_mp4(long, 24, 10)
            target = root / "timelapse" / "sun-flow.mp4"
            target.parent.mkdir()
            target.write_bytes(b"previous video")

            for clip, reason in (
                (short, "9 frames"),
                (long, "9 frames"),
                (root / "missing.mp4", "missing.mp4"),
            ):
                with (
                    self.subTest(clip=clip.name),
                    self.assertRaisesRegex(RuntimeError, reason),
                ):
                    stitch_morph_clips(
                        [full, clip, full], target, _stitch_config(root)
                    )

                self.assertEqual(target.read_bytes(), b"previous video")
                self.assertEqual(list(target.parent.iterdir()), [target])

    def test_stitch_joins_more_clips_than_can_be_open_at_once(self) -> None:
        """A timelapse can outgrow the limit on open files."""
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            clip = root / "clip.mp4"
            _make_ramp_mp4(clip, 24, 9)
            target = root / "timelapse" / "sun-flow.mp4"

            resource.setrlimit(resource.RLIMIT_NOFILE, (64, hard))
            try:
                stitch_morph_clips([clip] * 80, target, _stitch_config(root))
            finally:
                resource.setrlimit(resource.RLIMIT_NOFILE, (soft, hard))

            self.assertEqual(_probe_video(target), (64, 64, 1 + 80 * 8))

    def test_clean_source_kind_reads_cached_clean_photos(self) -> None:
        """source_kind='clean' renders flow-clean videos from clean cache."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            output = root / "timelapse"
            photos.mkdir()
            clean_dir = cache / CLEAN_PHOTOS_DIRNAME
            clean_dir.mkdir(parents=True)

            for name, ts in [
                ("20261216-134848-aaaa1111-sun.jpg", 1797428936),
                ("20261216-214338-bbbb2222-sun.jpg", 1797457426),
            ]:
                p = photos / name
                _make_jpeg(p, (30, 30, 30))
                os.utime(p, (ts, ts))

            for rec in scan_photos(photos):
                _make_jpeg(clean_dir / clean_photo_key(rec), (90, 120, 150))

            seen_inputs: list[tuple[Path, Path]] = []

            def fake_renderer(
                first: Path,
                second: Path,
                out: Path,
                cfg: MorphSyncConfig,
            ) -> None:
                seen_inputs.append((first, second))
                _make_solid_mp4(out, cfg, "teal")

            config = MorphSyncConfig(
                photos_dir=photos,
                cache_dir=cache,
                output_dir=output,
                streams=("sun",),
                source_kind="clean",
                width=128,
                height=128,
                transition_frames=9,
                fps=24,
                model_label="ltx-2.3+sam3.1",
            )
            report = sync_morph_timelapses(config, pair_renderer=fake_renderer)
            self.assertEqual(report.streams_built, 1)
            self.assertEqual(len(seen_inputs), 1)
            self.assertEqual(seen_inputs[0][0].parent, clean_dir)
            self.assertEqual(seen_inputs[0][1].parent, clean_dir)
            self.assertTrue((output / "sun-flow-clean.mp4").is_file())
            manifest = json.loads(
                (output / FLOW_CLEAN_MANIFEST_NAME).read_text(encoding="utf-8")
            )
            self.assertEqual(manifest["streams"][0]["model"], "ltx-2.3+sam3.1")
            self.assertEqual(
                manifest["streams"][0]["timestamps"], [1797428936, 1797457426]
            )

    def test_publishes_succeeded_streams_when_another_stream_fails(
        self,
    ) -> None:
        """A later stream failure preserves earlier outputs and keeps cache."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            output = root / "timelapse"
            photos.mkdir()

            for name, ts in [
                ("20261216-134848-11111111-sun.jpg", 1797428936),
                ("20261216-214338-22222222-sun.jpg", 1797457426),
                ("20261215-215002-33333333-sunset.jpg", 1797371410),
                ("20261216-215002-44444444-sunset.jpg", 1797457810),
            ]:
                path = photos / name
                _make_jpeg(path, (80, 90, 100))
                os.utime(path, (ts, ts))

            def flaky_renderer(
                first: Path,
                second: Path,
                out: Path,
                cfg: MorphSyncConfig,
            ) -> None:
                if "sunset" in first.name or "sunset" in second.name:
                    msg = "simulated GPU failure"
                    raise RuntimeError(msg)
                _make_solid_mp4(out, cfg, "navy")

            config = MorphSyncConfig(
                photos_dir=photos,
                cache_dir=cache,
                output_dir=output,
                streams=("sun", "sunset"),
                width=128,
                height=128,
                transition_frames=9,
                fps=24,
            )
            report = sync_morph_timelapses(
                config, pair_renderer=flaky_renderer
            )

            self.assertEqual(report.streams_built, 1)
            self.assertEqual(report.failed_streams, ("sunset",))
            self.assertTrue((output / "sun-flow.mp4").is_file())
            manifest = json.loads(
                (output / FLOW_MANIFEST_NAME).read_text(encoding="utf-8")
            )
            self.assertEqual(
                [item["id"] for item in manifest["streams"]], ["sun"]
            )

    def test_cli_returns_zero_when_no_streams_qualify(self) -> None:
        """CLI writes an empty morph manifest with fewer than two photos."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            output = root / "timelapse"
            photos.mkdir()
            rc = main(
                [
                    "--photos",
                    str(photos),
                    "--cache",
                    str(cache),
                    "--output",
                    str(output),
                ]
            )
            self.assertEqual(rc, 0)
            manifest = json.loads(
                (output / FLOW_MANIFEST_NAME).read_text(encoding="utf-8")
            )
            self.assertEqual(manifest["streams"], [])
            self.assertIsNone(manifest["updatedAt"])


if __name__ == "__main__":
    unittest.main()
