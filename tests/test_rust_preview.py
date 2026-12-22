"""Exercise the camera's native worker at the process boundary."""

import contextlib
import io
import os
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

from camera import camera
from camera.rust_preview import RustPreview


class RustPreviewTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def start_worker(self, source):
        binary = self.root / "preview"
        binary.write_text(
            f"#!{sys.executable}\n"
            "import struct, sys\n"
            "from pathlib import Path\n"
            f"receipt = Path({str(self.root / 'released')!r})\n"
            f"{source}"
        )
        binary.chmod(0o700)
        worker = RustPreview(binary, timeout=0.5)
        self.addCleanup(worker.stop)
        return worker

    def test_setting_write_requires_approval_and_returns_readback(self):
        worker = self.start_worker(
            "assert sys.argv[1:] == ['--update-setting', 'iso', '100']\n"
            "print('Current: M\\nEND\\nCurrent: 64\\n'"
            "'Choice: 0 100\\nEND', flush=True)\n"
            "if sys.stdin.buffer.read(1) == b'Y':\n"
            "    receipt.write_text('100')\n"
            "    print('100')\n"
        )

        def deny(output):
            raise ValueError("unavailable")

        with self.assertRaisesRegex(ValueError, "unavailable"):
            worker.update_setting("iso", "100", deny)
        self.assertFalse((self.root / "released").exists())

        def approve(output):
            self.assertIn("Current: 64", output)
            self.assertFalse((self.root / "released").exists())

        self.assertEqual(worker.update_setting("iso", "100", approve), "100")
        self.assertEqual((self.root / "released").read_text(), "100")

    def test_setting_write_unwraps_rust_custom_errors(self):
        after_approval = self.start_worker(
            "print('Current: A\\nEND\\nCurrent: Manual\\n'"
            "'Choice: 0 Automatic\\nEND', flush=True)\n"
            "sys.stdin.buffer.read(1)\n"
            "sys.stderr.write('Error: Custom { kind: Other, "
            'error: "Camera reports Manual after requesting Automatic" }\')\n'
            "sys.exit(1)\n"
        )
        with self.assertRaises(RuntimeError) as failure:
            after_approval.update_setting(
                "focusmode", "Automatic", lambda _out: None
            )
        self.assertEqual(
            str(failure.exception),
            "Camera reports Manual after requesting Automatic",
        )

        before_approval = self.start_worker(
            "sys.stderr.write('Error: Custom { kind: Other, "
            'error: "USB session open failed (-53)" }\')\n'
            "sys.exit(1)\n"
        )
        with self.assertRaises(RuntimeError) as early_failure:
            before_approval.update_setting(
                "focusmode", "Automatic", lambda _out: None
            )
        self.assertEqual(
            str(early_failure.exception), "USB session open failed (-53)"
        )

    def test_reuses_preview_session_and_releases_it_before_settings(self):
        worker = self.start_worker(
            "sequence = 0\n"
            "while sys.stdin.buffer.read(1) == b'P':\n"
            "    sequence += 1\n"
            "    jpeg = bytes((255, 216, sequence, 0))\n"
            "    sys.stdout.buffer.write(struct.pack('<III', 4, 59, sequence)"
            " + jpeg)\n"
            "    sys.stdout.flush()\n"
            "receipt.touch()\n"
        )
        with mock.patch.object(camera, "RUST_PREVIEW", worker):
            frame, state, _ = camera.preview_frame(False)
            self.assertEqual(frame, b"\xff\xd8\x01\x00")
            self.assertEqual(state["y"], 1 / 428)
            frame, state, _ = camera.preview_frame(False)
            self.assertEqual(frame, b"\xff\xd8\x02\x00")
            self.assertEqual(state["y"], 2 / 428)

            def read_settings(argv, **options):
                self.assertTrue((self.root / "released").exists())
                self.assertEqual(argv[0], worker.executable)
                return subprocess.CompletedProcess(argv, 0, "Current: 100", "")

            with mock.patch.object(
                subprocess, "run", side_effect=read_settings
            ):
                self.assertEqual(
                    camera.command("--get-config", "iso"), "Current: 100"
                )
            self.assertEqual(worker.frame()[0], b"\xff\xd8\x01\x00")

    def test_releases_usb_after_a_partial_reply_times_out(self):
        worker = self.start_worker(
            "sys.stdin.buffer.read(1)\n"
            "sys.stdout.buffer.write(b'partial')\n"
            "sys.stdout.flush()\n"
            "sys.stdin.buffer.read()\n"
            "receipt.touch()\n"
        )
        with self.assertRaises(TimeoutError):
            worker.frame()
        self.assertTrue((self.root / "released").exists())

    def test_refuses_oversized_reply_and_releases_usb(self):
        worker = self.start_worker(
            "sys.stdin.buffer.read(1)\n"
            "sys.stdout.buffer.write(struct.pack('<III', 9_000_000, 0, 0))\n"
            "sys.stdout.flush()\n"
            "sys.stdin.buffer.read()\n"
            "receipt.touch()\n"
        )
        with self.assertRaisesRegex(RuntimeError, "preview size"):
            worker.frame()
        self.assertTrue((self.root / "released").exists())

    def test_next_preview_reopens_after_worker_exits(self):
        worker = self.start_worker(
            "sys.stdin.buffer.read(1)\n"
            "if not receipt.exists():\n"
            "    receipt.touch()\n"
            "    sys.exit(1)\n"
            "sys.stdout.buffer.write(struct.pack('<III', 4, 10, 0)"
            " + bytes((255, 216, 255, 217)))\n"
        )
        with self.assertRaisesRegex(RuntimeError, "worker exited"):
            worker.frame()
        self.assertEqual(worker.frame(), (b"\xff\xd8\xff\xd9", 10, 0))

    def stop_service_during_live_view(self, closing_takes):
        """Return what the service printed. It has to end without an error."""
        worker = self.start_worker(
            "import time\n"
            "while sys.stdin.buffer.read(1) == b'P':\n"
            "    sys.stdout.buffer.write(struct.pack('<III', 4, 10, 0)"
            " + bytes((255, 216, 255, 217)))\n"
            "    sys.stdout.flush()\n"
            f"time.sleep({closing_takes})\n"
            "receipt.touch()\n"
        )
        folder = self.root / ".config/sony-pi-camera"
        folder.mkdir(parents=True)
        (folder / "camera-token").write_text("demo-key")
        with socket.create_server(("127.0.0.1", 0)) as free:
            port = free.getsockname()[1]
        service = subprocess.Popen(
            [sys.executable, camera.__file__],
            env=os.environ
            | {
                "HOME": str(self.root),
                "PI_CAMERA_PORT": str(port),
                "PI_CAMERA_BACKEND_BINARY": str(worker.executable),
            },
            stdout=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )

        def kill_what_is_left():
            """systemd does this as soon as the service itself has ended."""
            with contextlib.suppress(ProcessLookupError, PermissionError):
                os.killpg(service.pid, signal.SIGKILL)

        assert service.stdout is not None
        self.addCleanup(service.stdout.close)
        self.addCleanup(service.wait)
        self.addCleanup(kill_what_is_left)
        preview = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/preview",
            headers={"X-Camera-Token": "demo-key"},
        )
        for _ in range(100):
            try:
                with urllib.request.urlopen(preview, timeout=10) as response:
                    self.assertEqual(response.read(), b"\xff\xd8\xff\xd9")
                break
            except urllib.error.URLError:
                self.assertIsNone(service.poll())
                time.sleep(0.05)
        self.assertFalse((self.root / "released").exists())
        service.terminate()
        self.assertEqual(service.wait(timeout=10), 0)
        kill_what_is_left()
        return service.stdout.read()

    def test_stopped_service_closes_its_live_view_session_first(self):
        self.assertEqual(self.stop_service_during_live_view(0.5), "")
        time.sleep(0.7)
        self.assertTrue((self.root / "released").exists())

    def test_camera_that_hangs_does_not_keep_the_service_from_stopping(self):
        said = self.stop_service_during_live_view(60)
        self.assertIn("Camera session not closed", said)
        self.assertFalse((self.root / "released").exists())

    def test_stop_says_when_it_did_not_wait_for_a_photo(self):
        before = signal.getsignal(signal.SIGTERM)
        self.addCleanup(signal.signal, signal.SIGTERM, before)
        with (
            mock.patch.object(camera, "CONTROL", threading.Lock()) as control,
            mock.patch.object(camera, "LOCK", threading.Lock()),
            mock.patch.object(camera, "STOP_SECONDS", 0.1),
            mock.patch.object(
                camera.CameraHTTPServer, "activity", camera.Activity()
            ),
            contextlib.redirect_stdout(io.StringIO()) as said,
            control,
        ):
            camera.release_camera()
        self.assertIn("middle of a camera command", said.getvalue())
