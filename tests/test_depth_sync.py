"""Tests for Apple Depth Pro 2 depth cache normalization and sync."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from PIL import Image

from camera.depth import (
    DepthSyncConfig,
    normalize_depth_to_uint8,
    sync_depth_cache,
)
from camera.depth.sync import DepthEstimatorFn
from camera.timelapse import cache_key


def _make_photo(path: Path) -> None:
    """Create a small valid JPEG file at ``path``."""
    Image.new("RGB", (64, 48), (40, 80, 120)).save(path, "JPEG")


class DepthSyncTest(unittest.TestCase):
    """Verify back-to-front inverse-depth mapping and cache lifecycle."""

    def test_normalize_maps_far_background_low_and_near_foreground_high(
        self,
    ) -> None:
        """Far distances map near 0 and near foreground maps near 255."""
        grid = [
            [500.0, 500.0, 500.0, 500.0],
            [120.0, 120.0, 120.0, 120.0],
            [40.0, 40.0, 40.0, 40.0],
            [10.0, 10.0, 10.0, 10.0],
        ]
        img = normalize_depth_to_uint8(grid)
        self.assertEqual(img.mode, "L")
        self.assertEqual(img.size, (4, 4))
        far_px = img.getpixel((0, 0))
        mid_px = img.getpixel((0, 2))
        near_px = img.getpixel((0, 3))
        if not (
            isinstance(far_px, int)
            and isinstance(mid_px, int)
            and isinstance(near_px, int)
        ):
            self.fail("Expected integer L-mode pixels.")
        self.assertLess(far_px, mid_px)
        self.assertLess(mid_px, near_px)
        self.assertLessEqual(far_px, 10)
        self.assertGreaterEqual(near_px, 245)

    def test_sync_depth_cache_generates_skips_and_prunes(self) -> None:
        """Depth sync generates missing maps, skips fresh, and prunes old."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            photos.mkdir()
            first = photos / "20261216-134848-e2fa2f70-sun.jpg"
            second = photos / "20261216-214338-ebd13fdf-sun.jpg"
            _make_photo(first)
            _make_photo(second)
            orphan = cache / "depth" / "orphan.jpg"
            orphan.parent.mkdir(parents=True)
            orphan.write_bytes(b"stale")

            calls: list[Path] = []

            def fake_factory(_model_id: str) -> DepthEstimatorFn:
                def estimate(source: Path) -> list[list[float]]:
                    calls.append(source)
                    return [[200.0, 100.0], [30.0, 10.0]]

                return estimate

            cfg = DepthSyncConfig(photos_dir=photos, cache_dir=cache)
            report1 = sync_depth_cache(cfg, estimator_factory=fake_factory)
            self.assertEqual(report1.generated, 2)
            self.assertEqual(report1.skipped, 0)
            self.assertEqual(report1.pruned, 1)
            self.assertEqual(report1.failed, 0)
            self.assertFalse(orphan.exists())
            first_depth = cache / "depth" / cache_key(first.name)
            self.assertTrue(first_depth.is_file())
            with Image.open(first_depth) as saved_depth:
                self.assertEqual(saved_depth.size, (64, 48))

            calls.clear()
            report2 = sync_depth_cache(cfg, estimator_factory=fake_factory)
            self.assertEqual(report2.generated, 0)
            self.assertEqual(report2.skipped, 2)
            self.assertEqual(report2.pruned, 0)
            self.assertEqual(calls, [])

    def test_sync_depth_cache_clean_source_reads_clean_plates(self) -> None:
        """Clean depth sync reads cached clean plates into clean-depth."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            photos = root / "photos"
            cache = root / "cache"
            clean_dir = cache / "clean"
            photos.mkdir()
            clean_dir.mkdir(parents=True)

            raw_a = photos / "20261219-070000-aaaaaaaa-sunrise.jpg"
            raw_b = photos / "20261219-170000-bbbbbbbb-sunset.jpg"
            Image.new("RGB", (64, 48), (100, 120, 140)).save(raw_a, "JPEG")
            Image.new("RGB", (64, 48), (120, 100, 90)).save(raw_b, "JPEG")

            clean_a = clean_dir / cache_key(raw_a.name)
            Image.new("RGB", (64, 48), (110, 130, 150)).save(clean_a, "JPEG")

            orphan = cache / "clean-depth" / "orphan.jpg"
            orphan.parent.mkdir(parents=True)
            orphan.write_bytes(b"stale")

            seen: list[Path] = []

            def fake_factory(_model_id: str) -> DepthEstimatorFn:
                def estimate(source: Path) -> list[list[float]]:
                    seen.append(source)
                    return [[2.0, 5.0], [10.0, 20.0]]

                return estimate

            cfg = DepthSyncConfig(
                photos_dir=photos,
                cache_dir=cache,
                source_kind="clean",
            )
            report = sync_depth_cache(cfg, estimator_factory=fake_factory)
            self.assertEqual(report.generated, 1)
            self.assertEqual(report.skipped, 0)
            self.assertEqual(report.pruned, 1)
            self.assertEqual(report.failed, 0)
            self.assertEqual(seen, [clean_a])
            self.assertTrue(
                (cache / "clean-depth" / cache_key(raw_a.name)).is_file()
            )
            self.assertFalse(
                (cache / "clean-depth" / cache_key(raw_b.name)).exists()
            )
            self.assertFalse(orphan.exists())
