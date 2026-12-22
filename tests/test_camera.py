"""Exercise camera access and photo management through HTTP."""

import base64
import io
import json
import os
import select
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from unittest import mock

from PIL import Image

from camera import camera
from camera.gallery.sync import sync_gallery

SERVER = Path(__file__).resolve().parents[1] / "camera/camera.py"
SCHEDULE = SERVER.with_name("scheduled_capture.py")
# Hands over open ports the way systemd does.
LIKE_SYSTEMD = """
import fcntl, os, sys
server, *ports = sys.argv[1:]
ports = [fcntl.fcntl(int(port), fcntl.F_DUPFD, 50) for port in ports]
for number, port in enumerate(ports, 3):
    os.dup2(port, number)
os.environ.update(LISTEN_FDS=str(len(ports)), LISTEN_PID=str(os.getpid()))
os.execv(sys.executable, [sys.executable, server])
"""


def make_certificate(cert, key, name):
    options = (
        "req -x509 -newkey rsa:2048 -nodes -subj /CN=camera "
        "-addext basicConstraints=critical,CA:TRUE "
        f"-addext subjectAltName=DNS:{name}"
    ).split()
    subprocess.run(
        ["openssl", *options, "-keyout", str(key), "-out", str(cert)],
        check=True,
        capture_output=True,
    )


class ApertureTest(unittest.TestCase):
    def test_setting_rejects_shutter_changes_in_aperture_priority(self):
        worker = mock.Mock()

        def usb(name, value, validate):
            validate(
                "Current: A\nEND\n"
                "Current: 1/200\nReadonly: 0\nChoice: 0 1/250\nEND\n"
            )
            return value

        worker.update_setting.side_effect = usb
        with mock.patch.object(camera, "RUST_PREVIEW", worker):
            with self.assertRaisesRegex(ValueError, "Setting is unavailable"):
                camera.set_setting("shutterspeed", "1/250")

    def test_region_uses_native_levels_and_reports_measured_center(self):
        ratio, x, y = 0, 320, 214

        def usb(*args):
            nonlocal ratio, x, y
            if args[0] == "--get-config":
                return f"Current: {ratio}\nCurrent: {(x << 16) | y}"
            for press in args[1::4]:
                if press == "focusmagnifyexit=1":
                    ratio, x, y = 0, 320, 214
                elif press == "focusmagnify=1":
                    ratio = 59 if ratio == 0 else 117
                else:
                    dx, dy = {
                        "focusmagnifyright=1": (3, 0),
                        "focusmagnifyleft=1": (-3, 0),
                        "focusmagnifyup=1": (0, -3),
                        "focusmagnifydown=1": (0, 3),
                    }[press]
                    x, y = x + dx, y + dy
            return ""

        with (
            mock.patch.object(camera, "command", side_effect=usb),
            mock.patch.object(camera.time, "sleep"),
        ):
            for size, level in [(0, 5.9), (0.2, 5.9), (0.05, 11.7)]:
                with self.subTest(size=size):
                    state = camera.magnify_region(0.84, 0.37, size, size)
                    self.assertEqual(state["ratio"], level)
                    self.assertAlmostEqual(state["x"], 0.84, delta=0.008)
                    self.assertAlmostEqual(state["y"], 0.37, delta=0.012)
            state = camera.magnify_region(0, 1, 0, 0)
            self.assertAlmostEqual(state["x"], 0.5 / 5.9, delta=0.008)
            self.assertAlmostEqual(state["y"], 1 - 0.5 / 5.9, delta=0.012)
            with self.assertRaises(ValueError):
                camera.magnify_region(0.5, 0.5, float("nan"), 0.2)

    def test_focus_reports_camera_selected_point_and_lock(self):

        def device(*args):
            if args[0] == "--get-config":
                value = {
                    "d232": (80 << 16) | 64,
                    "focusmode": "Automatic",
                    "focusarea": "Flexible Spot: M",
                }[args[1]]
                return f"Current: {value}"
            return "Current: 2" if "d213" in args else ""

        with mock.patch.object(camera, "command", side_effect=device):
            result = camera.focus_at(0, 0)
            self.assertEqual(
                result, {"x": 80 / 639, "y": 64 / 427, "locked": True}
            )
            with self.assertRaises(ValueError):
                camera.focus_at(1.1, 0)

    def test_shutter_failure_restores_autofocus_mode(self):
        mode = "Automatic"

        def read_mode(_name):
            return {"current": mode}

        def write_mode(_name, selected):
            nonlocal mode
            mode = selected
            return mode

        with (
            mock.patch.object(camera, "setting", side_effect=read_mode),
            mock.patch.object(camera, "set_setting", side_effect=write_mode),
            self.assertRaisesRegex(RuntimeError, "Shutter failed"),
            camera.preserve_shutter_focus(),
        ):
            self.assertEqual(mode, "Manual")
            raise RuntimeError("Shutter failed")
        self.assertEqual(mode, "Automatic")

    def test_preserve_shutter_focus_skips_unrestorable_focus_mode(self):
        with (
            mock.patch.object(
                camera,
                "setting",
                return_value={
                    "current": "Unknown value 8009",
                    "choices": ["Manual", "Automatic"],
                    "readonly": False,
                },
            ),
            mock.patch.object(camera, "set_setting") as write_setting,
        ):
            with camera.preserve_shutter_focus():
                pass
        write_setting.assert_not_called()

    def test_body_controls_filter_invalid_choices_and_dial_overrides(self):
        ev = camera.parse_setting(
            "exposurecompensation",
            "Current: -0.7\nReadonly: 0\n"
            "Choice: 0 -0.7\nChoice: 1 -0.5\nChoice: 2 -0.3\nChoice: 3 0\n",
        )
        self.assertTrue(ev["readonly"])
        self.assertEqual(ev["choices"], ["-0.7", "-0.3", "0"])

        focus = camera.parse_setting(
            "focusmode",
            "Current: Automatic\nReadonly: 0\n"
            "Choice: 0 Manual\nChoice: 1 Automatic\n"
            "Choice: 2 Unknown value 8009\n",
        )
        self.assertEqual(focus["choices"], ["Manual", "Automatic"])

        drive = camera.parse_setting(
            "capturemode",
            "Current: Selftimer 2s\nReadonly: 0\n"
            "Choice: 0 Single Shot\nChoice: 1 Continuous Hi+ Speed\n"
            "Choice: 2 Selftimer 2s\n"
            "Choice: 3 Bracketing C 0.3 Steps 3 Pictures\n",
        )
        self.assertEqual(drive["choices"], ["Single Shot", "Selftimer 2s"])

        inactive_ct = camera.parse_setting(
            "colortemperature", "Readonly: 0\nCurrent: 0\n"
        )
        self.assertTrue(inactive_ct["readonly"])
        self.assertEqual(inactive_ct["choices"][0], "2500")
        self.assertEqual(inactive_ct["choices"][-1], "9900")

        active_ct = camera.parse_setting(
            "colortemperature", "Readonly: 0\nCurrent: 5500\n"
        )
        self.assertFalse(active_ct["readonly"])

        locked_ct = camera.parse_setting(
            "colortemperature", "Readonly: 1\nCurrent: 5500\n"
        )
        self.assertTrue(locked_ct["readonly"])

    def test_set_setting_rejects_ev_dial_and_inactive_color_temperature(self):
        for name, block, target in (
            (
                "exposurecompensation",
                "Current: -0.7\nReadonly: 0\nChoice: 0 -0.3\n",
                "-0.3",
            ),
            ("colortemperature", "Current: 0\nReadonly: 0\n", "5600"),
        ):
            worker = mock.Mock()
            worker.update_setting.side_effect = (
                lambda _n, value, validate, b=block: (
                    validate(f"Current: A\nEND\n{b}END\n") or value
                )
            )
            with (
                self.subTest(name=name),
                mock.patch.object(camera, "RUST_PREVIEW", worker),
                self.assertRaisesRegex(ValueError, "Setting is unavailable"),
            ):
                camera.set_setting(name, target)

        worker = mock.Mock()
        worker.update_setting.side_effect = lambda _n, value, validate: (
            validate("Current: A\nEND\nCurrent: 5500\nReadonly: 0\nEND\n")
            or value
        )
        with mock.patch.object(camera, "RUST_PREVIEW", worker):
            self.assertEqual(
                camera.set_setting("colortemperature", "5600"), "5600"
            )

    def test_still_exposure_choices_respect_body_and_mode(self):
        iso = ["Auto ISO", "25", "50", "64", "204800", "409600"]
        speeds = ["30", "32/10", "1/8000", "1/32000", "Bulb"]
        for name, choices, expected in [
            ("iso", iso, ["Auto ISO", "50", "64", "204800"]),
            ("shutterspeed", speeds, ["30", "32/10", "1/8000", "Bulb"]),
        ]:
            output = "\n".join(
                f"Choice: {i} {v}" for i, v in enumerate(choices)
            )
            with mock.patch.object(camera, "command", return_value=output):
                self.assertEqual(
                    camera.setting(name, "M")["choices"], expected
                )
                if name == "shutterspeed":
                    self.assertTrue(camera.setting(name, "A")["readonly"])
                    self.assertNotIn(
                        "Bulb", camera.setting(name, "S")["choices"]
                    )

    def test_aperture_choices_match_the_installed_lens(self):
        output = (
            "Current: f/1.2\nReadonly: 0\n"
            "Choice: 0 f/1\nChoice: 1 f/1.2\n"
            "Choice: 2 f/16\nChoice: 3 f/22\n"
        )
        with mock.patch.object(camera, "command", return_value=output):
            self.assertEqual(
                camera.setting("f-number")["choices"], ["f/1.2", "f/16"]
            )

    def test_settings_snapshot_preserves_mode_limits_and_battery(self):
        blocks = {
            "expprogram": "Current: A",
            "iso": "Current: 64\nChoice: 0 25\nChoice: 1 64",
            "shutterspeed": "Current: 1/200\nChoice: 0 1/200",
            "batterylevel": "Current: 72%",
        }
        names = ("expprogram", *camera.SETTINGS, "batterylevel")
        output = "".join(
            blocks.get(name, "Current: Automatic") + "\nEND\n"
            for name in names
        )
        with mock.patch.object(camera, "command", return_value=output):
            data = camera.settings_snapshot()
        self.assertEqual(data["mode"], "A")
        self.assertEqual(data["battery"], "72%")
        self.assertEqual(data["iso"]["choices"], ["64"])
        self.assertTrue(data["shutterspeed"]["readonly"])


class CameraTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.home = Path(cls.tmp.name)
        photos = cls.home / "camera-photos"
        photos.mkdir()
        (photos / "example.jpg").write_bytes(b"photo")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            cls.port = listener.getsockname()[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        env = os.environ.copy()
        env.update(HOME=str(cls.home), PI_CAMERA_PORT=str(cls.port))
        fake_camera = cls.home / "sony-pi-preview"
        fake_camera.write_text(
            "#!/bin/sh\n"
            'case "$1" in\n'
            '"") while [ "$(dd bs=1 count=1 2>/dev/null)" = P ]; do '
            "printf '\\007\\000\\000\\000\\073\\000\\000\\000"
            "\\326\\000\\100\\001\\377\\330frame'; done;;\n"
            '--get-config) if [ "$2" = "expprogram" ]; then '
            'while [ "$#" -gt 0 ]; do '
            'case "$2" in '
            "expprogram) printf 'Current: M\\n';; "
            "iso) printf 'Current: 100\\nReadonly: 0\\nChoice: 0 400\\n';; "
            "*) printf 'Current: Auto\\n';; esac; "
            "printf 'END\\n'; shift 2; done; "
            'elif [ "$2" = "imagequality" ]; then '
            'printf "Current: %s\\n" "$(cat "$HOME/quality")"; '
            'elif [ "$2" = "focusmode" ]; then '
            'printf "Current: %s\\n" "$(cat "$HOME/focus-mode")"; '
            'else cat "$HOME/viewport"; fi;;\n'
            "--update-setting) "
            "printf 'Current: M\\nEND\\n'; "
            'printf "Current: %s\\nReadonly: 0\\n" '
            '"$(cat "$HOME/focus-mode")"; '
            "printf 'Choice: 0 Manual\\nChoice: 1 Automatic\\nEND\\n'; "
            'if [ "$(dd bs=1 count=1 2>/dev/null)" = Y ]; then '
            'printf "%s\\n" "$3" > "$HOME/focus-mode"; '
            'printf "%s\\n" "$3"; fi;;\n'
            '--keep) if [ -f "$HOME/usb-open-timeout" ]; then '
            'rm "$HOME/usb-open-timeout"; '
            "printf '%s\\n' 'Error: Custom { kind: Other, "
            'error: "USB session open failed (-10)" }\' >&2; exit 1; fi; '
            'touch "$HOME/shutter"; out="${4%.%C}"; '
            'cat "$HOME/focus-mode" > "$HOME/focus-at-shutter"; '
            'while [ -e "$HOME/hold-shutter" ]; do sleep 0.02; done; '
            'cp "$HOME/original.jpg" "$out.jpg";;\n'
            "*) exit 1;;\nesac\n"
        )
        fake_camera.chmod(0o700)
        (cls.home / "focus-mode").write_text("Automatic\n")
        env["PI_CAMERA_BACKEND_BINARY"] = str(fake_camera)
        cls.env = env
        cls.process = subprocess.Popen([sys.executable, str(SERVER)], env=env)
        token_file = cls.home / ".config/sony-pi-camera/camera-token"
        for _ in range(100):
            if token_file.exists() and token_file.read_text():
                cls.token = token_file.read_text()
                break
            time.sleep(0.05)
        else:
            raise RuntimeError("Camera service did not start")

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate()
        cls.process.wait(timeout=5)
        cls.tmp.cleanup()

    def wake(self, *listeners, **env):
        ports = [listener.fileno() for listener in listeners]
        service = subprocess.Popen(
            [
                *(sys.executable, "-c", LIKE_SYSTEMD),
                *(str(SERVER), *map(str, ports)),
            ],
            env=dict(self.env, PI_CAMERA_IDLE_SECONDS="1", **env),
            pass_fds=ports,
        )
        self.addCleanup(service.wait)
        self.addCleanup(service.kill)
        return service

    def magnify(self):
        """Show the green part of a sideways photo at 5.9x."""
        (self.home / "viewport").write_text(
            f"Current: 59\nCurrent: {(480 << 16) | 107}\n"
        )
        (self.home / "quality").write_text("Extra Fine")
        original = Image.new("RGB", (320, 200), "red")
        original.paste((0, 250, 0), (208, 30, 271, 70))
        exif = Image.Exif()
        exif[274] = 6
        original.save(
            self.home / "original.jpg",
            format="MPO",
            save_all=True,
            append_images=[Image.new("RGB", (80, 50), "blue")],
            exif=exif,
        )
        return {"ratio": 5.9, "x": 0.75, "y": 0.25}

    def request(self, path, token=None, data=None, origin=None, base=None):
        headers = {}
        if token is not None:
            headers["X-Camera-Token"] = token
        if origin is not None:
            headers["Origin"] = origin
        body = None if data is None else json.dumps(data).encode()
        return urllib.request.urlopen(
            urllib.request.Request((base or self.base) + path, body, headers),
            timeout=10,
        )

    def setUp(self):
        (self.home / "camera-photos/example.jpg").write_bytes(b"photo")

    def test_photos_require_token_and_can_be_downloaded(self):
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("/api/photos")
        self.assertEqual(error.exception.code, 403)
        with self.request("/api/photos", self.token) as response:
            self.assertEqual(json.load(response), ["example.jpg"])
        with self.request("/api/photos/example.jpg", self.token) as response:
            self.assertEqual(response.read(), b"photo")

    def test_schedule_requires_token_and_same_origin_to_write(self):
        for token, data, origin in (
            (None, None, None),
            (None, {}, self.base),
            (self.token, {}, None),
            (self.token, {}, "https://another.example"),
        ):
            with self.subTest(token=bool(token), origin=origin):
                with self.assertRaises(urllib.error.HTTPError) as error:
                    self.request("/api/schedule", token, data, origin)
                self.assertEqual(error.exception.code, 403)

    def test_preview_reports_the_camera_magnifier_viewport(self):
        with self.request("/api/preview", self.token) as response:
            self.assertEqual(response.read(), b"\xff\xd8frame")
            self.assertEqual(response.headers["X-Preview-Backend"], "rust")
            self.assertEqual(response.headers["X-Magnification"], "5.9")
            self.assertEqual(response.headers["X-Magnifier-X"], "0.5")
            self.assertEqual(response.headers["X-Magnifier-Y"], "0.5")

    def test_advice_input_requires_key_and_returns_preview_with_settings(self):
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request("/api/advice-input")
        self.assertEqual(error.exception.code, 403)
        with self.request("/api/advice-input", self.token) as response:
            data = json.load(response)
        self.assertEqual(base64.b64decode(data["jpeg"]), b"\xff\xd8frame")
        self.assertEqual(data["magnification"], 5.9)
        self.assertEqual(data["settings"]["mode"], "M")
        self.assertEqual(data["settings"]["iso"]["choices"], ["400"])

    def test_timer_shoots_only_after_successful_advice_when_enabled(self):
        config = self.home / "ai.json"
        shutter = self.home / "shutter"
        (self.home / "viewport").write_text("Current: 0\nCurrent: 20971734")
        Image.new("RGB", (96, 64)).save(self.home / "original.jpg")
        runtime = self.home / "node"
        runtime.write_text(
            "#!/bin/sh\n"
            "cat > /dev/null\n"
            'if [ -e "$HOME/shutter" ]; then exit 1; fi\n'
            'if [ -e "$HOME/provider-fails" ]; then\n'
            "  printf '%s\\n' 'AI provider request failed.' >&2\n"
            "  exit 1\n"
            "fi\n"
            "printf '%s\\n' "
            """'{"assessment":"Raise ISO","suggestions":[]}'\n"""
        )
        runtime.chmod(0o700)
        env = os.environ.copy()
        env.update(
            HOME=str(self.home),
            PI_CAMERA_PORT=str(self.port),
            STATE_DIRECTORY=str(self.home),
        )
        env["PATH"] = str(self.home) + os.pathsep + env["PATH"]
        failure = self.home / "provider-fails"

        def run_timer():
            shutter.unlink(missing_ok=True)
            return subprocess.run(
                [sys.executable, str(SCHEDULE)],
                env=env,
                capture_output=True,
                text=True,
                timeout=5,
                check=False,
            )

        try:
            ordinary = run_timer()
            self.assertEqual(ordinary.returncode, 0, ordinary.stderr)
            self.assertTrue(shutter.exists())
            self.assertNotIn("AI advice:", ordinary.stdout)

            config.write_text('{"enabled": true}')
            enabled = run_timer()
            self.assertEqual(enabled.returncode, 0, enabled.stderr)
            self.assertIn("Raise ISO", enabled.stdout)
            self.assertIn("Saved", enabled.stdout)
            self.assertTrue(shutter.exists())

            failure.touch()
            optional = run_timer()
            self.assertEqual(optional.returncode, 0, optional.stderr)
            self.assertIn("provider request failed", optional.stderr)
            self.assertTrue(shutter.exists())
            config.write_text('{"enabled": true, "requireAdvice": true}')
            failed = run_timer()
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn("provider request failed", failed.stderr)
            self.assertFalse(shutter.exists())
        finally:
            config.unlink(missing_ok=True)
            runtime.unlink(missing_ok=True)
            failure.unlink(missing_ok=True)

    def test_camera_refuses_competing_operations_during_capture(self):
        (self.home / "viewport").write_text("Current: 0\nCurrent: 20971734")
        Image.new("RGB", (96, 64)).save(self.home / "original.jpg")
        shutter = self.home / "shutter"
        shutter.unlink(missing_ok=True)
        hold = self.home / "hold-shutter"
        hold.touch()
        with ThreadPoolExecutor(max_workers=1) as pool:
            capture = pool.submit(
                self.request, "/api/capture", self.token, {}, self.base
            )
            try:
                for _ in range(100):
                    if shutter.exists():
                        break
                    time.sleep(0.02)
                self.assertTrue(shutter.exists())
                for path, data in [
                    ("/api/preview", None),
                    ("/api/settings", None),
                    ("/api/advice-input", None),
                    ("/api/focus", {"x": 0.5, "y": 0.5}),
                ]:
                    with self.assertRaises(urllib.error.HTTPError) as error:
                        self.request(path, self.token, data, self.base)
                    with error.exception as response:
                        self.assertEqual(response.code, 409)
                        self.assertIn(
                            "Camera busy", json.load(response)["error"]
                        )
            finally:
                hold.unlink()
            with capture.result() as response:
                (name,) = json.load(response)["files"]
                (self.home / "camera-photos" / name).unlink()
        with self.request("/api/preview", self.token) as response:
            self.assertEqual(response.read(), b"\xff\xd8frame")

    def test_capture_saves_magnified_sensor_region_with_orientation(self):
        viewport = self.magnify()
        with self.request(
            "/api/capture", self.token, {"viewport": viewport}, self.base
        ) as response:
            (name,) = json.load(response)["files"]
        self.addCleanup((self.home / "camera-photos" / name).unlink)
        self.assertEqual(
            (self.home / "focus-at-shutter").read_text().strip(), "Manual"
        )
        self.assertEqual(
            (self.home / "focus-mode").read_text().strip(), "Automatic"
        )
        for prefix in ("/api/photos/", "/api/thumbnail/"):
            with self.request(prefix + name, self.token) as response:
                with Image.open(io.BytesIO(response.read())) as saved:
                    self.assertEqual(saved.size, (34, 54))
                    pixel = saved.getpixel((0, 0))
                    assert isinstance(pixel, tuple)
                    r, g, b = pixel
                    self.assertGreater(g, max(r, b) + 150)

    def test_companion_gets_the_untouched_photo_and_crops_the_same_area(self):
        viewport = self.magnify()
        photos = self.home / "camera-photos"
        with self.request(
            "/api/capture", self.token, {"viewport": viewport}, self.base
        ) as response:
            (cropped_on_pi,) = json.load(response)["files"]
        with (
            socket.create_server(("127.0.0.1", 0)) as listener,
            tempfile.TemporaryDirectory() as gallery,
        ):
            self.wake(listener, PI_CAMERA_COMPANION="1")
            base = f"http://127.0.0.1:{listener.getsockname()[1]}"
            with self.request(
                "/api/capture/scheduled",
                *(self.token, {"viewport": viewport}, base, base),
            ) as response:
                (name,) = json.load(response)["files"]
            self.addCleanup((photos / cropped_on_pi).unlink)
            self.addCleanup((photos / name).unlink)
            self.assertTrue(name.endswith("-framed-59-480-107.jpg"), name)
            badges = {
                entry["name"]: entry["scheduled"]
                for entry in camera.gallery_details(photos)
            }
            self.assertEqual(badges[name], "scheduled")
            self.assertEqual(
                (photos / name).read_bytes(),
                (self.home / "original.jpg").read_bytes(),
            )
            sync_gallery(photos, Path(gallery))
            self.assertEqual(
                (Path(gallery) / name).read_bytes(),
                (photos / cropped_on_pi).read_bytes(),
            )

    def test_service_sleeps_when_idle_and_starts_for_a_waiting_request(self):
        with (
            socket.create_server(("127.0.0.1", 0)) as listener,
            ThreadPoolExecutor(1) as pool,
        ):
            base = f"http://127.0.0.1:{listener.getsockname()[1]}"
            for _ in range(2):
                waiting = pool.submit(
                    self.request, "/api/photos", self.token, base=base
                )
                service = self.wake(listener)
                with waiting.result(timeout=15) as response:
                    self.assertIn("example.jpg", json.load(response))
                self.assertEqual(service.wait(timeout=15), 0)

    def test_encrypted_port_wakes_it_and_silent_clients_let_it_sleep(self):
        folder = self.home / ".config/sony-pi-camera"
        cert, key = folder / "camera.crt", folder / "camera.key"
        host = f"{socket.gethostname()}.local"
        make_certificate(cert, key, host)
        self.addCleanup(cert.unlink)
        self.addCleanup(key.unlink)
        client = ssl.create_default_context(cafile=str(cert))
        client.minimum_version = ssl.TLSVersion.TLSv1_2
        with (
            socket.create_server(("127.0.0.1", 0)) as local,
            socket.create_server(("::1", 0), family=socket.AF_INET6) as lan,
        ):
            address = lan.getsockname()[:2]
            for silent in (local.getsockname(), address):
                self.addCleanup(socket.create_connection(silent).close)
            waiting = socket.create_connection(address, timeout=15)
            service = self.wake(local, lan)
            with client.wrap_socket(waiting, server_hostname=host) as secure:
                secure.sendall(
                    f"GET /api/photos HTTP/1.0\r\nHost: {host}:{address[1]}"
                    f"\r\nX-Camera-Token: {self.token}\r\n\r\n".encode()
                )
                answer = b"".join(iter(lambda: secure.recv(4096), b""))
            self.assertIn(b"example.jpg", answer)
            self.assertEqual(service.wait(timeout=15), 0)

    def test_a_request_that_comes_too_late_waits_for_the_next_start(self):
        activity = camera.Activity()
        listener = socket.create_server(("127.0.0.1", 0))
        with (
            mock.patch.object(camera.CameraHTTPServer, "activity", activity),
            mock.patch.object(camera, "IDLE_SECONDS", 0),
            camera.http_server(listener) as server,
        ):
            Thread(target=server.serve_forever, daemon=True).start()
            self.assertTrue(activity.close_when_idle())
            with socket.create_connection(listener.getsockname()):
                time.sleep(0.5)
                # systemd sees the same and starts the service again.
                self.assertTrue(select.select([listener], [], [], 0)[0])
            activity.lock.release()
            server.shutdown()

    def test_service_finishes_a_long_exposure_before_it_sleeps(self):
        self.finish_a_long_exposure(lambda service: None)

    def test_stopped_service_still_finishes_a_long_exposure(self):
        self.finish_a_long_exposure(subprocess.Popen.terminate)

    def finish_a_long_exposure(self, meanwhile):
        (self.home / "viewport").write_text("Current: 0\nCurrent: 20971734")
        Image.new("RGB", (96, 64)).save(self.home / "original.jpg")
        (self.home / "shutter").unlink(missing_ok=True)
        hold = self.home / "hold-shutter"
        hold.touch()
        self.addCleanup(hold.unlink, missing_ok=True)
        with (
            socket.create_server(("127.0.0.1", 0)) as listener,
            ThreadPoolExecutor(1) as pool,
        ):
            base = f"http://127.0.0.1:{listener.getsockname()[1]}"
            service = self.wake(listener)
            capture = pool.submit(
                self.request, "/api/capture", self.token, {}, base, base
            )
            while not (self.home / "shutter").exists():
                self.assertIsNone(service.poll())
                time.sleep(0.05)
            meanwhile(service)
            time.sleep(2.5)
            self.assertIsNone(service.poll())
            hold.unlink()
            with capture.result(timeout=15) as response:
                (name,) = json.load(response)["files"]
            saved = self.home / "camera-photos" / name
            self.addCleanup(saved.unlink)
            self.assertTrue(saved.is_file())
            self.assertEqual(service.wait(timeout=15), 0)

    def test_thumbnail_resizes_an_ordinary_jpeg_and_applies_orientation(self):
        path = self.home / "camera-photos" / "thumbnail-fixture.jpg"
        exif = Image.Exif()
        exif[274] = 6
        Image.new("RGB", (1600, 800), "red").save(path, exif=exif)
        self.addCleanup(path.unlink)
        with self.request(
            "/api/thumbnail/thumbnail-fixture.jpg", self.token
        ) as response:
            self.assertEqual(response.headers.get_content_type(), "image/jpeg")
            with Image.open(io.BytesIO(response.read())) as image:
                self.assertEqual(image.size, (128, 256))
                self.assertIsNone(image.getexif().get(274))

    def test_capture_rejects_stale_frame_and_raw_only_before_shutter(self):
        (self.home / "shutter").unlink(missing_ok=True)
        (self.home / "viewport").write_text("Current: 59\nCurrent: 20971734")
        (self.home / "quality").write_text("RAW")
        for ratio, message in [(1, "Framing changed"), (5.9, "Select JPEG")]:
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.request(
                    "/api/capture",
                    self.token,
                    {"viewport": {"ratio": ratio, "x": 0.5, "y": 0.5}},
                    self.base,
                )
            self.assertIn(message, json.load(error.exception)["error"])
            self.assertFalse((self.home / "shutter").exists())

    def test_full_frame_capture_retains_camera_file(self):
        (self.home / "viewport").write_text("Current: 0\nCurrent: 20971734")
        original = self.home / "original.jpg"
        Image.new("RGB", (96, 64), "blue").save(original)
        with self.request("/api/capture", self.token, {}, self.base) as resp:
            (name,) = json.load(resp)["files"]
        saved = self.home / "camera-photos" / name
        self.addCleanup(saved.unlink)
        self.assertEqual(saved.read_bytes(), original.read_bytes())

    def test_display_opens_primary_mpo_frame_and_preserves_original_download(
        self,
    ):
        name = "multi-picture.jpg"
        saved = self.home / "camera-photos" / name
        self.addCleanup(saved.unlink)
        Image.new("RGB", (96, 64), "blue").save(
            saved,
            format="MPO",
            save_all=True,
            append_images=[Image.new("RGB", (24, 16), "red")],
        )
        with self.request(
            "/api/photos/" + name + "?display=1", self.token
        ) as response:
            with Image.open(io.BytesIO(response.read())) as image:
                self.assertEqual(image.format, "JPEG")
                self.assertEqual(image.size, (96, 64))
                self.assertEqual(
                    image.getchannel("B").getextrema(), (254, 254)
                )
        with self.request("/api/photos/" + name, self.token) as response:
            self.assertEqual(response.read(), saved.read_bytes())

    def test_https_photo_display_streams_from_the_start_of_each_jpeg_range(
        self,
    ):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            cert, key = root / "localhost.crt", root / "localhost.key"
            make_certificate(cert, key, "localhost")
            client = ssl.create_default_context(cafile=str(cert))
            frame = Image.new("RGB", (96, 64), "blue")
            frame.save(root / "single.jpg")
            frame.save(
                root / "multi.jpg",
                format="MPO",
                append_images=[Image.new("RGB", (24, 16), "red")],
            )
            with (
                camera.https_server(
                    socket.create_server(("127.0.0.1", 0)), cert, key
                ) as server,
                mock.patch.object(camera, "PHOTOS", root),
                mock.patch.object(camera, "TOKEN", self.token, create=True),
            ):
                address = f"localhost:{server.server_address[1]}"
                server.allowed_hosts = (address,)
                worker = Thread(target=server.serve_forever)
                worker.start()
                # Other clients are served while this one stays silent.
                port = server.server_address[1]
                silent = socket.create_connection(("127.0.0.1", port))
                self.addCleanup(silent.close)
                try:
                    for name in ("single.jpg", "multi.jpg"):
                        with self.subTest(name=name):
                            request = urllib.request.Request(
                                f"https://{address}/api/photos/{name}?display=1",
                                headers={"X-Camera-Token": self.token},
                            )
                            with urllib.request.urlopen(
                                request, context=client, timeout=5
                            ) as response:
                                content = response.read()
                            with Image.open(io.BytesIO(content)) as image:
                                self.assertEqual(image.format, "JPEG")
                                self.assertEqual(image.size, (96, 64))
                                self.assertEqual(
                                    image.getchannel("B").getextrema(),
                                    (254, 254),
                                )
                            if name == "single.jpg":
                                self.assertEqual(
                                    content, (root / name).read_bytes()
                                )
                finally:
                    server.shutdown()
                    worker.join()

    def test_scheduled_job_saves_a_gallery_photo_after_usb_open_timeout(self):
        (self.home / "viewport").write_text("Current: 0\nCurrent: 20971734")
        Image.new("RGB", (72, 48)).save(self.home / "original.jpg")
        (self.home / "usb-open-timeout").touch()
        self.addCleanup(
            (self.home / "usb-open-timeout").unlink, missing_ok=True
        )
        job = subprocess.run(
            [sys.executable, str(SERVER.with_name("scheduled_capture.py"))],
            env=dict(
                os.environ,
                HOME=str(self.home),
                PI_CAMERA_PORT=str(self.port),
                TRIGGER_UNIT="sony-pi-capture@camera.timer",
            ),
            check=True,
            capture_output=True,
            text=True,
            timeout=15,
        )
        self.assertIn("USB session open timed out. Retrying", job.stdout)
        name = job.stdout.splitlines()[-1].removeprefix("Saved ")
        self.assertEqual(
            (self.home / "focus-at-shutter").read_text().strip(), "Automatic"
        )
        saved = self.home / "camera-photos" / name
        self.addCleanup(saved.unlink)
        with self.request("/api/photos", self.token) as response:
            self.assertIn(name, json.load(response))
        with self.request("/api/photos?details=1", self.token) as response:
            entry = next(
                item for item in json.load(response) if item["name"] == name
            )
            self.assertEqual(entry["scheduled"], "scheduled")

    def test_scheduled_job_ignores_stale_systemd_trigger_timestamp(self):
        received = []

        class FakeCamera(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length) or b"{}")
                received.append((self.path, body))
                payload = json.dumps(
                    {"ok": True, "files": ["20261209-214906-sunset.jpg"]}
                ).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, format, *args):
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), FakeCamera)
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            before = time.time_ns() // 1000
            subprocess.run(
                [
                    sys.executable,
                    str(SERVER.with_name("scheduled_capture.py")),
                ],
                env=dict(
                    os.environ,
                    HOME=str(self.home),
                    PI_CAMERA_PORT=str(server.server_port),
                    TRIGGER_UNIT="sony-pi-capture@camera.timer",
                    TRIGGER_TIMER_REALTIME_USEC="1796823399740614",
                ),
                check=True,
                capture_output=True,
                text=True,
                timeout=15,
            )
            after = time.time_ns() // 1000
            subprocess.run(
                [
                    sys.executable,
                    str(SERVER.with_name("scheduled_capture.py")),
                ],
                env={
                    k: v
                    for k, v in os.environ.items()
                    if not k.startswith("TRIGGER_")
                }
                | {
                    "HOME": str(self.home),
                    "PI_CAMERA_PORT": str(server.server_port),
                },
                check=True,
                capture_output=True,
                text=True,
                timeout=15,
            )
        finally:
            server.shutdown()
            worker.join()
            server.server_close()
        self.assertEqual(len(received), 2)
        self.assertEqual(received[0][0], "/api/capture/scheduled")
        trigger_micros = received[0][1]["triggerMicros"]
        self.assertIsInstance(trigger_micros, int)
        self.assertGreaterEqual(trigger_micros, before)
        self.assertLessEqual(trigger_micros, after)
        self.assertEqual(
            received[1], ("/api/capture", {"triggerMicros": None})
        )

    def test_delete_requires_same_origin_and_deletes_selected_photo(self):
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.request(
                "/api/delete",
                self.token,
                {"name": "example.jpg"},
                "http://evil.example",
            )
        self.assertEqual(error.exception.code, 403)
        self.assertTrue((self.home / "camera-photos/example.jpg").exists())
        with self.request(
            "/api/delete", self.token, {"name": "example.jpg"}, self.base
        ) as response:
            self.assertTrue(json.load(response)["ok"])
        self.assertFalse((self.home / "camera-photos/example.jpg").exists())

    def test_gallery_lists_transferred_photos_by_saved_time(self):
        with tempfile.TemporaryDirectory(
            dir=self.home / "camera-photos"
        ) as folder:
            picture = Path(folder) / "card.jpg"
            picture.write_bytes(b"transfer")
            hidden = Path(folder) / ".private"
            hidden.mkdir()
            (hidden / "hidden.jpg").write_bytes(b"hidden")
            (Path(folder) / ".hidden.jpg").write_bytes(b"hidden")
            (Path(folder) / "alias.jpg").symlink_to(picture)
            (Path(folder) / "alias-dir").symlink_to(hidden)
            os.mkfifo(Path(folder) / "pipe")
            os.utime(picture, (100, 100))
            relative = picture.relative_to(self.home / "camera-photos")
            with self.request("/api/photos?details=1", self.token) as result:
                entries = json.load(result)
            self.assertEqual(entries[0]["name"], "example.jpg")
            self.assertEqual(
                entries[-1],
                {
                    "name": str(relative),
                    "saved": 100,
                    "bytes": 8,
                    "scheduled": False,
                },
            )
            self.assertEqual(
                [
                    entry["name"]
                    for entry in entries
                    if entry["name"].startswith(
                        relative.parent.as_posix() + "/"
                    )
                ],
                [relative.as_posix()],
            )
            with self.request(f"/api/photos/{relative}", self.token) as result:
                self.assertEqual(result.read(), b"transfer")
