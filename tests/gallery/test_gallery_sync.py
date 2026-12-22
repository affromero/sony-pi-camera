"""Exercise how photos reach the gallery and leave it again."""

from __future__ import annotations

import contextlib
import fcntl
import io
import os
import shutil
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image

from camera.gallery.sync import main, sync_gallery

ORIENTATION = 0x0112
ROTATED = 6
PLAIN = "20261216-134848-aaaa1111-sun.jpg"
# Taken at 2.0x around the middle of the picture.
MAGNIFIED = "20261217-134848-bbbb2222-sun-framed-20-320-214.jpg"
TAKEN_NS = 1_797_000_000_123_456_789


def _add_photo(
    folder: Path, name: str, color: str = "navy", *, turned: bool = False
) -> Path:
    """Save a 640 x 428 photo with a white square in its middle."""
    path = folder / name
    path.parent.mkdir(parents=True, exist_ok=True)
    image = Image.new("RGB", (640, 428), color)
    image.paste("white", (310, 204, 330, 224))
    exif = Image.Exif()
    if turned:
        exif[ORIENTATION] = ROTATED
    image.save(path, "JPEG", quality=95, exif=exif)
    os.utime(path, ns=(TAKEN_NS, TAKEN_NS))
    return path


def _color_at(photo: Path, x: int, y: int) -> bytes:
    """Return the red, green and blue values of one pixel."""
    with Image.open(photo) as image:
        return image.convert("RGB").crop((x, y, x + 1, y + 1)).tobytes()


def _names(folder: Path) -> list[str]:
    """List every file below a folder."""
    return sorted(
        path.relative_to(folder).as_posix()
        for path in folder.rglob("*")
        if path.is_file()
    )


class GallerySyncTest(unittest.TestCase):
    """The gallery shows what the Pi holds, and magnified photos cropped."""

    def setUp(self) -> None:
        """Create the copy of the Pi's folder and a gallery next to it."""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.incoming = Path(folder.name) / "incoming"
        self.photos = Path(folder.name) / "photos"
        self.incoming.mkdir()

    def run_command(self) -> tuple[int, str]:
        """Run the command line and return its exit code and errors."""
        errors = io.StringIO()
        with (
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(errors),
        ):
            code = main(
                [
                    *("--incoming", str(self.incoming)),
                    *("--photos", str(self.photos)),
                ]
            )
        return code, errors.getvalue()

    def test_ordinary_photos_take_no_extra_space(self) -> None:
        """Photos in subfolders arrive too, and unfinished files do not."""
        plain = _add_photo(self.incoming, PLAIN)
        nested = _add_photo(self.incoming, "2026-11-21/DSC001.JPG")
        raw = self.incoming / "DSC002.ARW"
        raw.write_bytes(b"raw")
        _add_photo(self.incoming, ".capture-1234/unfinished.jpg")
        report = sync_gallery(self.incoming, self.photos)
        self.assertEqual((report.added, report.removed), (3, 0))
        self.assertEqual(
            _names(self.photos),
            ["2026-11-21/DSC001.JPG", PLAIN, "DSC002.ARW"],
        )
        for source in (plain, nested, raw):
            shown = self.photos / source.relative_to(self.incoming)
            self.assertTrue(shown.samefile(source))

    def test_magnified_photos_are_cropped_and_keep_their_time(self) -> None:
        """The crop is upright although the camera stores it on its side."""
        source = _add_photo(self.incoming, MAGNIFIED, turned=True)
        original = source.read_bytes()
        sync_gallery(self.incoming, self.photos)
        shown = self.photos / MAGNIFIED
        with Image.open(shown) as image:
            self.assertEqual(image.size, (214, 320))
            self.assertNotIn(ORIENTATION, image.getexif())
        self.assertGreater(min(_color_at(shown, 107, 160)), 200)
        self.assertLess(_color_at(shown, 2, 2)[0], 60)
        self.assertEqual(shown.stat().st_mtime_ns, TAKEN_NS)
        self.assertEqual(source.read_bytes(), original)

    def test_a_photo_deleted_on_the_pi_leaves_the_gallery(self) -> None:
        """An emptied camera folder empties the gallery as well."""
        plain = _add_photo(self.incoming, PLAIN)
        magnified = _add_photo(self.incoming, MAGNIFIED)
        nested = _add_photo(self.incoming, "2026-11-21/DSC001.JPG")
        sync_gallery(self.incoming, self.photos)
        magnified.unlink()
        nested.unlink()
        report = sync_gallery(self.incoming, self.photos)
        self.assertEqual((report.added, report.removed), (0, 2))
        self.assertEqual(_names(self.photos), [PLAIN])
        plain.unlink()
        sync_gallery(self.incoming, self.photos)
        self.assertEqual(_names(self.photos), [])

    def test_known_photos_are_left_alone(self) -> None:
        """A second run crops nothing again."""
        for name in (PLAIN, MAGNIFIED):
            _add_photo(self.incoming, name)
        sync_gallery(self.incoming, self.photos)
        before = [(self.photos / name).stat() for name in (PLAIN, MAGNIFIED)]
        report = sync_gallery(self.incoming, self.photos)
        self.assertEqual((report.added, report.removed), (0, 0))
        after = [(self.photos / name).stat() for name in (PLAIN, MAGNIFIED)]
        self.assertEqual(
            [(info.st_ino, info.st_mtime_ns) for info in before],
            [(info.st_ino, info.st_mtime_ns) for info in after],
        )

    def test_a_replaced_photo_is_shown_in_its_new_version(self) -> None:
        """A newer file under the same name replaces the one shown."""
        for name in (PLAIN, MAGNIFIED):
            _add_photo(self.incoming, name)
        sync_gallery(self.incoming, self.photos)
        for name in (PLAIN, MAGNIFIED):
            (self.incoming / name).unlink()
            newer = _add_photo(self.incoming, name, "maroon")
            os.utime(newer, ns=(TAKEN_NS + 1, TAKEN_NS + 1))
        report = sync_gallery(self.incoming, self.photos)
        self.assertEqual((report.added, report.removed), (2, 0))
        for name in (PLAIN, MAGNIFIED):
            color = _color_at(self.photos / name, 2, 2)
            self.assertGreater(color[0], color[2])

    def test_a_damaged_magnified_photo_does_not_stop_the_others(self) -> None:
        """The command names the photo it could not crop and fails."""
        deleted = _add_photo(self.incoming, PLAIN)
        intact = _add_photo(self.incoming, MAGNIFIED).read_bytes()
        later = "20261218-134848-cccc3333-sun.jpg"
        for damaged in (
            intact[:900],
            # Pillow reports broken metadata as a syntax error.
            intact.replace(b"Exif\0\0MM", b"Exif\0\0ZZ"),
        ):
            with self.subTest(size=len(damaged)):
                self.assertNotEqual(damaged, intact)
                shutil.rmtree(self.photos, ignore_errors=True)
                _add_photo(self.photos, PLAIN)
                deleted.unlink(missing_ok=True)
                (self.incoming / MAGNIFIED).write_bytes(damaged)
                _add_photo(self.incoming, later)
                code, errors = self.run_command()
                self.assertEqual(code, 1)
                self.assertIn(MAGNIFIED, errors)
                self.assertEqual(_names(self.photos), [later])
        _add_photo(self.incoming, MAGNIFIED)
        self.assertEqual(self.run_command(), (0, ""))
        self.assertEqual(_names(self.photos), [MAGNIFIED, later])

    def test_a_photo_deleted_during_another_run_does_not_come_back(
        self,
    ) -> None:
        """A run waits for the one before it and then looks again."""
        _add_photo(self.incoming, PLAIN)
        sync_gallery(self.incoming, self.photos)
        other_run = os.open(self.photos, os.O_RDONLY)
        self.addCleanup(os.close, other_run)
        fcntl.flock(other_run, fcntl.LOCK_EX)
        with ThreadPoolExecutor(1) as pool:
            waiting = pool.submit(sync_gallery, self.incoming, self.photos)
            time.sleep(0.3)
            self.assertFalse(waiting.done())
            (self.incoming / PLAIN).unlink()
            fcntl.flock(other_run, fcntl.LOCK_UN)
            self.assertEqual(waiting.result(timeout=10).removed, 1)
        self.assertEqual(_names(self.photos), [])

    def test_a_killed_run_leaves_no_copy_behind(self) -> None:
        """The next run clears what the killed one was working on."""
        _add_photo(self.incoming, PLAIN)
        _add_photo(self.photos, ".gallery-staging/photo")
        sync_gallery(self.incoming, self.photos)
        self.assertEqual(_names(self.photos), [PLAIN])

    def test_a_missing_copy_leaves_the_gallery_alone(self) -> None:
        """A folder that is not there is no reason to delete photos."""
        _add_photo(self.incoming, PLAIN)
        sync_gallery(self.incoming, self.photos)
        shutil.rmtree(self.incoming)
        with self.assertRaises(NotADirectoryError):
            sync_gallery(self.incoming, self.photos)
        self.assertEqual(_names(self.photos), [PLAIN])


if __name__ == "__main__":
    unittest.main()
