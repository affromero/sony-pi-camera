"""Behavioral tests for SAM 3.1 vehicle removal and clean timelapse sync."""

from __future__ import annotations

import importlib.util
import json
import os
import stat
import sys
import tempfile
import unittest
from collections.abc import Sequence
from pathlib import Path

from PIL import Image, ImageDraw
from pydantic import ValidationError

from camera.clean.plate import (
    VehicleMaskerFn,
    compute_tile_boxes,
    remove_masked_vehicles,
)
from camera.clean.sync import (
    CLEAN_MANIFEST_NAME,
    CLEAN_PHOTOS_DIRNAME,
    VEHICLE_MASKS_DIRNAME,
    CleanSyncConfig,
    clean_photo_key,
    main,
    sync_clean_timelapses,
)
from camera.timelapse import scan_photos


def _make_photo(path: Path, color: tuple[int, int, int]) -> None:
    """Create a small JPEG still on disk."""
    Image.new("RGB", (160, 120), color).save(path, "JPEG")


def _make_fake_ffmpeg(path: Path) -> str:
    """Create an executable stub writing fake MP4 bytes to argv[-1]."""
    script = (
        f"#!{sys.executable}\n"
        "import pathlib, sys\n"
        "pathlib.Path(sys.argv[-1]).write_bytes(b'fake-clean-mp4')\n"
    )
    path.write_text(script, encoding="utf-8")
    path.chmod(stat.S_IRWXU)
    return str(path)


class CleanSyncTest(unittest.TestCase):
    """Verify mask caching, clean-plate generation, encoding, and pruning."""

    def test_compute_tile_boxes_covers_entire_image(self) -> None:
        """Tiled grid starts with full frame and covers every corner pixel."""
        boxes = compute_tile_boxes(6000, 4000, cols=3, rows=2, overlap=0.15)
        self.assertEqual(len(boxes), 7)
        self.assertEqual(boxes[0], (0, 0, 6000, 4000))
        self.assertTrue(any(x0 == 0 and y0 == 0 for x0, y0, _, _ in boxes[1:]))
        self.assertTrue(
            any(x1 == 6000 and y1 == 4000 for _, _, x1, y1 in boxes[1:])
        )

    def test_rejects_empty_vehicle_prompts(self) -> None:
        """CleanSyncConfig rejects empty prompt lists."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(ValidationError):
                CleanSyncConfig(
                    photos_dir=root / "p",
                    cache_dir=root / "c",
                    output_dir=root / "o",
                    prompts=(),
                )

    def test_caches_masks_builds_clean_streams_and_prunes_orphans(
        self,
    ) -> None:
        """Masks and clean stills cache cleanly and encode real clean MP4s."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            output = root / "timelapse"
            photos.mkdir()

            specs = [
                (
                    "20261216-134848-aaaa1111-sun.jpg",
                    1797428936,
                    (40, 80, 120),
                ),
                (
                    "20261216-214338-bbbb2222-sun.jpg",
                    1797457426,
                    (70, 90, 130),
                ),
            ]
            for name, ts, color in specs:
                p = photos / name
                _make_photo(p, color)
                os.utime(p, (ts, ts))

            orphan_mask = cache / VEHICLE_MASKS_DIRNAME / "orphan.png"
            orphan_mask.parent.mkdir(parents=True)
            orphan_mask.write_bytes(b"stale")
            orphan_clean = cache / CLEAN_PHOTOS_DIRNAME / "orphan.jpg"
            orphan_clean.parent.mkdir(parents=True)
            orphan_clean.write_bytes(b"stale")

            mask_calls = 0
            clean_calls = 0

            def fake_masker_factory(
                _cfg: CleanSyncConfig,
            ) -> VehicleMaskerFn:
                def infer(img: Image.Image) -> Image.Image:
                    nonlocal mask_calls
                    mask_calls += 1
                    mask = Image.new("L", img.size, 0)
                    ImageDraw.Draw(mask).rectangle((20, 20, 40, 40), fill=255)
                    return mask

                return infer

            def fake_cleaner(
                target: Image.Image,
                _mask: Image.Image,
                neighbors: Sequence[tuple[Image.Image, Image.Image]],
                _dilate: int,
            ) -> Image.Image:
                nonlocal clean_calls
                clean_calls += 1
                self.assertEqual(len(neighbors), 1)
                return target.copy()

            fake_ffmpeg = _make_fake_ffmpeg(root / "fake-ffmpeg.py")
            cfg = CleanSyncConfig(
                photos_dir=photos,
                cache_dir=cache,
                output_dir=output,
                ffmpeg_bin=fake_ffmpeg,
            )
            report = sync_clean_timelapses(
                cfg, masker_factory=fake_masker_factory, cleaner=fake_cleaner
            )
            self.assertEqual(
                (
                    report.masks_generated,
                    report.photos_cleaned,
                    report.streams_built,
                    report.pruned,
                    report.failed,
                ),
                (2, 2, 2, 2, 0),
            )
            self.assertFalse(orphan_mask.exists() or orphan_clean.exists())
            self.assertTrue((output / "sun-clean.mp4").is_file())
            self.assertTrue((output / "all-clean.mp4").is_file())

            manifest = json.loads(
                (output / CLEAN_MANIFEST_NAME).read_text(encoding="utf-8")
            )
            self.assertEqual(
                [item["id"] for item in manifest["streams"]], ["sun", "all"]
            )
            self.assertEqual(manifest["streams"][0]["model"], "sam3.1")
            self.assertEqual(manifest["streams"][0]["frames"], 2)

            # Second run reuses all cached masks, clean stills, and MP4s.
            second = sync_clean_timelapses(
                cfg, masker_factory=fake_masker_factory, cleaner=fake_cleaner
            )
            self.assertEqual(
                (
                    second.masks_generated,
                    second.masks_cached,
                    second.photos_cleaned,
                    second.photos_cached,
                    second.streams_built,
                    second.streams_skipped,
                ),
                (0, 2, 0, 2, 0, 2),
            )
            self.assertEqual((mask_calls, clean_calls), (2, 2))

    @unittest.skipUnless(
        importlib.util.find_spec("cv2") is not None
        and importlib.util.find_spec("numpy") is not None,
        "cv2 and numpy required to exercise temporal clean-plate compositing",
    )
    def test_remove_masked_vehicles_replaces_car_from_clean_neighbor(
        self,
    ) -> None:
        """A vehicle blob is replaced by real background from a neighbor."""
        bg_color = (90, 95, 100)
        target = Image.new("RGB", (160, 120), bg_color)
        ImageDraw.Draw(target).rectangle((60, 45, 95, 70), fill=(240, 20, 20))
        target_mask = Image.new("L", (160, 120), 0)
        ImageDraw.Draw(target_mask).rectangle((60, 45, 95, 70), fill=255)

        neighbor = Image.new("RGB", (160, 120), bg_color)
        neighbor_mask = Image.new("L", (160, 120), 0)

        cleaned = remove_masked_vehicles(
            target, target_mask, [(neighbor, neighbor_mask)], dilate_px=4
        )
        center = cleaned.getpixel((75, 55))
        self.assertIsInstance(center, tuple)
        if isinstance(center, tuple):
            self.assertLess(abs(center[0] - bg_color[0]), 8)
            self.assertLess(abs(center[1] - bg_color[1]), 8)
            self.assertLess(abs(center[2] - bg_color[2]), 8)
        # Unmasked corner stays untouched.
        self.assertEqual(cleaned.getpixel((5, 5)), bg_color)

    def test_cli_succeeds_on_empty_directory(self) -> None:
        """CLI writes an empty clean manifest with no scheduled stills."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            photos.mkdir()
            rc = main(
                [
                    "--photos",
                    str(photos),
                    "--cache",
                    str(root / "cache"),
                    "--output",
                    str(root / "timelapse"),
                ]
            )
            self.assertEqual(rc, 0)
            manifest = json.loads(
                (root / "timelapse" / CLEAN_MANIFEST_NAME).read_text(
                    encoding="utf-8"
                )
            )
            self.assertEqual(manifest["streams"], [])


class CleanPhotoReuseTest(unittest.TestCase):
    """A clean photo is made again only when what it was made from changed."""

    root: Path
    broken_masks: bool

    def setUp(self) -> None:
        """Start with an empty gallery and a working vehicle masker."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / "photos").mkdir()
        self.broken_masks = False

    def _photo(self, minute: int) -> str:
        """Take or replace the photo of one minute and return its name."""
        name = f"20261216-12{minute:02d}00-{minute:08x}-sun.jpg"
        path = self.root / "photos" / name
        taken = 1797422400 + minute * 60 + int(path.exists())
        _make_photo(path, (40 + minute, 80, 120))
        os.utime(path, (taken, taken))
        return name

    def _sync(self, max_neighbors: int = 2, dilate_px: int = 12) -> set[str]:
        """Sync and return the photos whose clean copy was written."""

        def masker_factory(_config: CleanSyncConfig) -> VehicleMaskerFn:
            def infer(image: Image.Image) -> Image.Image:
                if self.broken_masks:
                    msg = "out of memory"
                    raise RuntimeError(msg)
                return Image.new("L", image.size, 0)

            return infer

        def cleaner(
            target: Image.Image,
            _mask: Image.Image,
            _neighbors: Sequence[tuple[Image.Image, Image.Image]],
            _dilate: int,
        ) -> Image.Image:
            return target.copy()

        before = self._clean_files()
        sync_clean_timelapses(
            CleanSyncConfig(
                photos_dir=self.root / "photos",
                cache_dir=self.root / "cache",
                output_dir=self.root / "timelapse",
                max_neighbors=max_neighbors,
                dilate_px=dilate_px,
                ffmpeg_bin=_make_fake_ffmpeg(self.root / "fake-ffmpeg.py"),
            ),
            masker_factory=masker_factory,
            cleaner=cleaner,
        )
        after = self._clean_files()
        return {name for name in after if after[name] != before.get(name)}

    def _clean_files(self) -> dict[str, tuple[int, int]]:
        """Identify the clean copy of each photo that has one."""
        found: dict[str, tuple[int, int]] = {}
        for record in scan_photos(self.root / "photos"):
            folder = self.root / "cache" / CLEAN_PHOTOS_DIRNAME
            path = folder / clean_photo_key(record)
            if path.is_file():
                info = path.stat()
                found[record.rel_posix] = (info.st_ino, info.st_mtime_ns)
        return found

    def test_new_photo_leaves_older_clean_photos_alone(self) -> None:
        """Only the added photo is made, whether it is newest or in between."""
        first = {self._photo(minute) for minute in (0, 1, 5, 6)}
        self.assertEqual(self._sync(), first)

        newest = self._photo(7)
        self.assertEqual(self._sync(), {newest})
        between = self._photo(3)
        self.assertEqual(self._sync(), {between})
        self.assertEqual(self._sync(), set())

    def test_clean_photo_made_from_few_neighbors_is_improved(self) -> None:
        """Early photos are made again until they have enough neighbors."""
        early = {self._photo(0), self._photo(1)}
        self.assertEqual(self._sync(), early)

        third = self._photo(2)
        self.assertEqual(self._sync(), early | {third})
        fourth = self._photo(3)
        self.assertEqual(self._sync(), {fourth})

    def test_changed_or_deleted_neighbor_makes_its_users_again(self) -> None:
        """No clean photo keeps pixels from a photo that changed or is gone."""
        morning = {self._photo(minute) for minute in (0, 1, 2)}
        evening = {self._photo(minute) for minute in (40, 41, 42)}
        self.assertEqual(self._sync(), morning | evening)

        self._photo(1)
        self.assertEqual(self._sync(), morning)

        deleted = self._photo(41)
        self._sync()
        (self.root / "photos" / deleted).unlink()
        self.assertEqual(self._sync(), evening - {deleted})

    def test_changed_settings_make_every_clean_photo_again(self) -> None:
        """A new mask margin or a smaller neighbor budget applies to all."""
        photos = {self._photo(minute) for minute in (0, 1, 2)}
        self.assertEqual(self._sync(), photos)

        self.assertEqual(self._sync(dilate_px=20), photos)
        self.assertEqual(self._sync(dilate_px=20, max_neighbors=1), photos)
        self.assertEqual(self._sync(dilate_px=20, max_neighbors=1), set())

    def test_failed_mask_leaves_other_clean_photos_alone(self) -> None:
        """A new photo without a mask waits and does not disturb the rest."""
        photos = {self._photo(minute) for minute in (0, 1, 2)}
        self.assertEqual(self._sync(), photos)

        added = self._photo(3)
        self.broken_masks = True
        self.assertEqual(self._sync(), set())
        self.broken_masks = False
        self.assertEqual(self._sync(), {added})


if __name__ == "__main__":
    unittest.main()
