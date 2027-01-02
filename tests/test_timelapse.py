"""Exercise daily timelapse building and image cache preparation."""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image

from camera import timelapse


def make_jpeg(path: Path, size: tuple[int, int], orientation: int = 1) -> None:
    image = Image.new("RGB", size, (40, 90, 140))
    exif = Image.Exif()
    if orientation != 1:
        exif[274] = orientation
    image.save(path, "JPEG", exif=exif)


class TimelapseTest(unittest.TestCase):
    def test_cache_bakes_exif_orientation_and_prunes_removed_photos(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            photos.mkdir()
            rotated = photos / "20261210-133733-aaaaaaaa-sunrise.jpg"
            # Orientation 6 rotates a 3000x2000 sensor image to 2000x3000.
            make_jpeg(rotated, (3000, 2000), orientation=6)
            (photos / "20261210-133733-aaaaaaaa-sunrise.arw").write_bytes(
                b"raw"
            )
            orphan_thumb = cache / "thumbs" / "deadbeef.jpg"
            orphan_thumb.parent.mkdir(parents=True)
            orphan_thumb.write_bytes(b"stale")
            in_flight = cache / "thumbs" / ".tmp-active.jpg"
            in_flight.write_bytes(b"writing")

            records = timelapse.scan_photos(photos)
            display_map = timelapse.sync_cache(records, cache)

            key = timelapse.cache_key(rotated.name)
            thumb_file = cache / "thumbs" / key
            display_file = cache / "display" / key
            self.assertEqual(display_map[rotated.name], display_file)
            self.assertFalse(orphan_thumb.exists())
            self.assertTrue(in_flight.exists())

            with Image.open(thumb_file) as thumb:
                self.assertLessEqual(max(thumb.size), timelapse.THUMB_MAX_DIM)
                self.assertGreater(thumb.height, thumb.width)
            self.assertEqual(
                (cache / "thumbs" / ".spec")
                .read_text(encoding="utf-8")
                .strip(),
                timelapse.THUMB_SPEC,
            )
            with Image.open(display_file) as display:
                self.assertLessEqual(
                    max(display.size), timelapse.DISPLAY_MAX_DIM
                )
                self.assertGreater(display.height, display.width)

    def test_build_overwrites_streams_skips_unchanged_and_cleans_removed(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            output = root / "timelapse"
            photos.mkdir()

            files = [
                ("20261210-133733-11111111-sunrise.jpg", 1796909853),
                ("20261211-133823-22222222-sunrise.jpg", 1796996303),
                ("20261210-135000-66666666-sun.jpg", 1796910600),
                (
                    "20261211-135100-77777777-sun-framed-20-320-214.jpg",
                    1796997060,
                ),
                ("20261210-214908-33333333-sunset.jpg", 1796939348),
                ("20261211-214915-44444444-sunset.jpg", 1797025755),
                ("20261210-150000-55555555.jpg", 1796914800),
            ]
            for name, ts in files:
                target = photos / name
                make_jpeg(target, (640, 426))
                os.utime(target, (ts, ts))

            ffmpeg_calls: list[list[str]] = []

            def fake_ffmpeg(cmd, **_kwargs):
                ffmpeg_calls.append(cmd)
                concat_path = Path(cmd[cmd.index("-i") + 1])
                concat_text = concat_path.read_text(encoding="utf-8")
                self.assertIn("ffconcat version 1.0", concat_text)
                Path(cmd[-1]).write_bytes(b"fake-mp4-data")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(
                timelapse.subprocess, "run", side_effect=fake_ffmpeg
            ):
                manifest = timelapse.build_timelapses(
                    photos, output, cache_dir=cache, fps=4
                )

            self.assertEqual(
                [s["id"] for s in manifest["streams"]],
                ["sunrise", "sunset", "sun", "all"],
            )
            by_id = {s["id"]: s for s in manifest["streams"]}
            self.assertEqual(by_id["sunrise"]["frames"], 2)
            # Default width/height match native photo dimensions (640x426).
            self.assertEqual(by_id["sunrise"]["width"], 640)
            self.assertEqual(by_id["sunrise"]["height"], 426)
            self.assertEqual(by_id["sunset"]["frames"], 2)
            self.assertEqual(by_id["sun"]["frames"], 2)
            self.assertEqual(by_id["sun"]["label"], "Sun angle")
            # Manual unscheduled capture is excluded from all scheduled.
            self.assertEqual(by_id["all"]["frames"], 6)
            self.assertEqual(
                by_id["all"]["timestamps"],
                [
                    1796909853,
                    1796910600,
                    1796939348,
                    1796996303,
                    1796997060,
                    1797025755,
                ],
            )
            self.assertEqual(len(ffmpeg_calls), 4)
            expected_counts = {
                "sunrise": "2",
                "sunset": "2",
                "sun": "2",
                "all": "6",
            }
            for cmd in ffmpeg_calls:
                self.assertIn("-g", cmd)
                self.assertIn("+faststart", cmd)
                self.assertIn("-video_track_timescale", cmd)
                self.assertEqual(
                    cmd[cmd.index("-video_track_timescale") + 1], "60000"
                )
                self.assertEqual(cmd[cmd.index("-threads") + 1], "4")
                self.assertIn("-frames:v", cmd)
                stem = Path(cmd[-1]).stem.split("-")[1]
                self.assertEqual(
                    cmd[cmd.index("-frames:v") + 1], expected_counts[stem]
                )
            self.assertEqual(
                sorted(p.name for p in output.glob("*.mp4")),
                ["all.mp4", "sun.mp4", "sunrise.mp4", "sunset.mp4"],
            )
            for stream_id in ("sunrise", "sunset", "sun", "all"):
                self.assertTrue((output / f"{stream_id}.jpg").is_file())

            # Second run with unchanged inputs skips re-encoding.
            ffmpeg_calls.clear()
            with mock.patch.object(
                timelapse.subprocess, "run", side_effect=fake_ffmpeg
            ):
                second = timelapse.build_timelapses(
                    photos, output, cache_dir=cache, fps=4
                )
            self.assertEqual(ffmpeg_calls, [])
            self.assertEqual(second["updatedAt"], manifest["updatedAt"])

            # Removing a sunset shot drops sunset below 2 frames and cleans it.
            (photos / "20261211-214915-44444444-sunset.jpg").unlink()
            with mock.patch.object(
                timelapse.subprocess, "run", side_effect=fake_ffmpeg
            ):
                third = timelapse.build_timelapses(
                    photos, output, cache_dir=cache, fps=4
                )
            self.assertEqual(
                [s["id"] for s in third["streams"]], ["sunrise", "sun", "all"]
            )
            self.assertFalse((output / "sunset.mp4").exists())
            self.assertFalse((output / "sunset.jpg").exists())
            saved = json.loads((output / "manifest.json").read_text("utf-8"))
            self.assertEqual(
                [s["id"] for s in saved["streams"]], ["sunrise", "sun", "all"]
            )

    def test_full_res_timelapse_uses_original_high_res_frames(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            output = root / "timelapse"
            photos.mkdir()

            p1 = photos / "20261216-134848-11111111-sun.jpg"
            p2 = photos / "20261216-214338-22222222-sun.jpg"
            make_jpeg(p1, (3000, 2000))
            make_jpeg(p2, (3000, 2000))

            concat_contents: list[str] = []

            def fake_ffmpeg(cmd, **_kwargs):
                concat_path = Path(cmd[cmd.index("-i") + 1])
                concat_contents.append(concat_path.read_text(encoding="utf-8"))
                Path(cmd[-1]).write_bytes(b"fake-highres-mp4")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(
                timelapse.subprocess, "run", side_effect=fake_ffmpeg
            ):
                manifest = timelapse.build_timelapses(
                    photos, output, cache_dir=cache, fps=4
                )

            by_id = {s["id"]: s for s in manifest["streams"]}
            self.assertEqual(by_id["sun"]["width"], 3000)
            self.assertEqual(by_id["sun"]["height"], 2000)
            # Full-res frames (> DISPLAY_MAX_DIM) read directly from photos,
            # not the 2048px display proxy.
            self.assertTrue(concat_contents)
            self.assertIn(str(p1.resolve()), concat_contents[0])
            self.assertNotIn(str(cache.resolve()), concat_contents[0])
            # A browser-safe 2048px web playback copy is also generated from
            # the display proxy cache so hardware decoders play cleanly.
            self.assertTrue((output / "sun-web.mp4").is_file())
            self.assertTrue((output / "all-web.mp4").is_file())
            self.assertGreaterEqual(len(concat_contents), 2)
            self.assertIn(str(cache / "display"), concat_contents[1])

    def test_web_playback_dimensions_and_ffmpeg_profile(self):
        self.assertIsNone(timelapse.web_playback_dimensions(1920, 1280))
        self.assertIsNone(timelapse.web_playback_dimensions(2048, 1366))
        self.assertEqual(
            timelapse.web_playback_dimensions(6000, 4000), (2048, 1366)
        )
        self.assertEqual(
            timelapse.web_playback_dimensions(4000, 6000), (1366, 2048)
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            frame = root / "frame.jpg"
            make_jpeg(frame, (128, 96))
            out = root / "sun-web.mp4"
            recorded: list[list[str]] = []

            def fake_run(cmd, **_kwargs):
                recorded.append(cmd)
                Path(cmd[-1]).write_bytes(b"web-mp4")
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(
                timelapse.subprocess, "run", side_effect=fake_run
            ):
                timelapse.encode_video(
                    [frame, frame],
                    out,
                    fps=4,
                    width=2048,
                    height=1366,
                    crf=20,
                    ffmpeg_bin="ffmpeg",
                    web_safe=True,
                )

            self.assertEqual(len(recorded), 1)
            cmd = recorded[0]
            self.assertEqual(cmd[cmd.index("-profile:v") + 1], "high")
            self.assertEqual(cmd[cmd.index("-level:v") + 1], "5.0")
            self.assertEqual(cmd[cmd.index("-color_range") + 1], "tv")
            self.assertEqual(cmd[cmd.index("-colorspace") + 1], "bt709")
            self.assertIn("out_range=tv", cmd[cmd.index("-vf") + 1])
