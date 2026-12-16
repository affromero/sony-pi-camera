"""Security, exploit, and edge-case tests for ``camera.capture_hook``."""

import io
import json
import socketserver
import stat
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Self, cast

from PIL import Image
from pydantic import TypeAdapter

from camera.capture_hook import (
    AmbiguousCaptureError,
    CameraApiError,
    CameraClient,
    CaptureResult,
    GateContractError,
    GateLoadError,
    HookConfig,
    HookRunner,
    load_camera_token,
    load_gate,
    load_hook_config,
    parse_loopback_upstream,
    validate_camera_token,
)
from camera.capture_hook.cli import main as cli_main

_OWNER_FILE_MODE = 0o600
_OWNER_DIR_MODE = 0o700
_RESULT_ADAPTER = TypeAdapter(CaptureResult)


class _SecurityCameraState:
    """Mutable state for the loopback security-test camera server."""

    def __init__(self, token: str, preview_jpeg: bytes) -> None:
        self.token = token
        self.preview_jpeg = preview_jpeg
        self.preview_requests = 0
        self.capture_requests = 0
        self.capture_transient_errors: list[tuple[int, str]] = []
        self.drop_capture_connection = False
        self.capture_ok = True
        self.truncate_preview = False


class _SecurityHTTPServer(ThreadingHTTPServer):
    """Loopback HTTP server holding ``_SecurityCameraState``."""

    def __init__(
        self,
        address: tuple[str, int],
        state: _SecurityCameraState,
    ) -> None:
        super().__init__(address, _SecurityCameraHandler)
        self.camera_state = state


class _SecurityCameraHandler(BaseHTTPRequestHandler):
    """Loopback handler supporting fault injection for security tests."""

    protocol_version = "HTTP/1.1"

    @property
    def _state(self) -> _SecurityCameraState:
        return cast(_SecurityHTTPServer, self.server).camera_state

    def _send_json(self, status: int, payload: object) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self) -> None:
        """Serve ``/api/preview`` with optional truncation fault injection."""
        if self.headers.get("X-Camera-Token") != self._state.token:
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Unauthorized"})
            return
        self._state.preview_requests += 1
        data = self._state.preview_jpeg
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "image/jpeg")
        if self._state.truncate_preview:
            self.send_header("Content-Length", str(len(data) + 50))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data[:10])
            self.close_connection = True
            return
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Magnification", "1.0")
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        """Serve ``/api/capture`` with optional drop or ``ok=False`` faults."""
        length = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(length)
        if self._state.capture_transient_errors:
            status, err = self._state.capture_transient_errors.pop(0)
            self._send_json(status, {"error": err})
            return
        self._state.capture_requests += 1
        if self._state.drop_capture_connection:
            self.close_connection = True
            return
        self._send_json(
            HTTPStatus.OK,
            {"ok": self._state.capture_ok, "files": ["shot.jpg"]},
        )

    def log_request(
        self,
        code: int | str = "-",
        size: int | str = "-",
    ) -> None:
        """Silence request logs during tests."""
        _ = (code, size)


class _SecurityCameraServer:
    """Context manager running ``_SecurityHTTPServer`` on loopback."""

    def __init__(self, state: _SecurityCameraState) -> None:
        self.state = state
        self._server: _SecurityHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def upstream(self) -> str:
        """Return the loopback HTTP origin of the running server."""
        if self._server is None:
            msg = "Server is not running"
            raise RuntimeError(msg)
        return f"http://127.0.0.1:{self._server.server_port}"

    def __enter__(self) -> Self:
        """Start the background server."""
        self._server = _SecurityHTTPServer(("127.0.0.1", 0), self.state)
        self._thread = threading.Thread(
            target=self._server.serve_forever,
            daemon=True,
        )
        self._thread.start()
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: object,
    ) -> None:
        """Shut down the background server."""
        _ = (exc_type, exc, tb)
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)


def _make_jpeg_bytes() -> bytes:
    """Create a small valid RGB JPEG image."""
    buf = io.BytesIO()
    Image.new("RGB", (24, 16), color=(80, 140, 200)).save(buf, format="JPEG")
    return buf.getvalue()


def _write_private(path: Path, text: str) -> Path:
    """Write a UTF-8 file with owner-only ``0600`` permissions."""
    path.write_text(text, encoding="utf-8")
    path.chmod(_OWNER_FILE_MODE)
    return path


class _UnixHTTPServer(socketserver.UnixStreamServer):
    """Minimal HTTP/1.1 server listening on a local Unix domain socket."""

    def __init__(self, sock_path: Path, token: str, jpeg: bytes) -> None:
        self.token = token
        self.jpeg = jpeg
        self.capture_count = 0
        super().__init__(str(sock_path), _UnixHandler)


class _UnixHandler(BaseHTTPRequestHandler):
    """HTTP handler serving preview and capture over a Unix domain socket."""

    protocol_version = "HTTP/1.1"

    def do_GET(self) -> None:
        """Serve ``/api/preview`` after checking Host and token."""
        server = self.server
        if not isinstance(server, _UnixHTTPServer):
            self.send_response(HTTPStatus.INTERNAL_SERVER_ERROR)
            self.end_headers()
            return
        if (
            self.headers.get("Host") != "127.0.0.1:8765"
            or self.headers.get("X-Camera-Token") != server.token
        ):
            self.send_response(HTTPStatus.FORBIDDEN)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "image/jpeg")
        self.send_header("Content-Length", str(len(server.jpeg)))
        self.send_header("X-Magnification", "1.0")
        self.end_headers()
        self.wfile.write(server.jpeg)

    def do_POST(self) -> None:
        """Serve ``/api/capture`` after checking Host, Origin, and token."""
        length = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(length)
        server = self.server
        if not isinstance(server, _UnixHTTPServer):
            self.send_response(HTTPStatus.INTERNAL_SERVER_ERROR)
            self.end_headers()
            return
        if (
            self.headers.get("Host") != "127.0.0.1:8765"
            or self.headers.get("Origin") != "http://127.0.0.1:8765"
            or self.headers.get("X-Camera-Token") != server.token
        ):
            self.send_response(HTTPStatus.FORBIDDEN)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        server.capture_count += 1
        body = json.dumps({"ok": True, "files": ["unix-shot.jpg"]}).encode()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_request(
        self,
        code: int | str = "-",
        size: int | str = "-",
    ) -> None:
        """Silence request logs during tests."""
        _ = (code, size)


class CaptureHookSecurityTest(unittest.TestCase):
    """Regression tests for exploit mitigations and subtle edge cases."""

    def setUp(self) -> None:
        """Create an isolated private directory and valid JPEG fixture."""
        self._tmp = tempfile.TemporaryDirectory(prefix="hook-sec-test-")
        self.root = Path(self._tmp.name)
        self.root.chmod(_OWNER_DIR_MODE)
        self.access_key = "secure-fixture-key-123"
        self.token_file = _write_private(
            self.root / "camera-token",
            self.access_key + "\n",
        )
        self.jpeg = _make_jpeg_bytes()

    def tearDown(self) -> None:
        """Clean up temporary test files."""
        self._tmp.cleanup()

    def test_symlink_script_and_config_are_rejected(self) -> None:
        """Symlinks are rejected via O_NOFOLLOW for scripts and configs."""
        real_script = _write_private(
            self.root / "real_hook.py",
            "def should_capture(ctx): return True\n",
        )
        link_script = self.root / "link_hook.py"
        link_script.symlink_to(real_script)

        cfg = HookConfig(script=link_script, token_file=self.token_file)
        with self.assertRaises(GateLoadError):
            load_gate(cfg)

        real_cfg = _write_private(
            self.root / "real.json",
            json.dumps({"script": real_script.name}),
        )
        link_cfg = self.root / "link.json"
        link_cfg.symlink_to(real_cfg)
        with self.assertRaises(GateLoadError):
            load_hook_config(link_cfg)

    def test_token_requires_owner_only_mode_and_redacts_invalid_chars(
        self,
    ) -> None:
        """0644 tokens fail; CRLF tokens fail without leaking the token."""
        loose = self.root / "loose-token"
        loose.write_text("valid-token\n", encoding="utf-8")
        loose.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IRGRP | stat.S_IROTH)
        with self.assertRaises(GateLoadError):
            load_camera_token(loose)

        bad_value = "secret-xyz\r\nX-Injected: 1"
        with self.assertRaises(CameraApiError) as ctx:
            validate_camera_token(bad_value)
        self.assertNotIn("secret-xyz", str(ctx.exception))
        self.assertNotIn("X-Injected", str(ctx.exception))

    def test_upstream_rejects_port_zero_missing_port_and_redacts_creds(
        self,
    ) -> None:
        """Malformed, port-0, IPv6, and credentialed upstreams fail cleanly."""
        for bad in (
            "http://127.0.0.1:0",
            "http://127.0.0.1",
            "http://[::1]:8765",
            "http://127.0.0.1:99999",
            "http://[::1",
        ):
            with self.assertRaises(CameraApiError):
                parse_loopback_upstream(bad)

        with self.assertRaises(CameraApiError) as ctx:
            parse_loopback_upstream("http://user:topsecret@127.0.0.1:8765/x")
        self.assertNotIn("topsecret", str(ctx.exception))

    def test_unix_socket_upstream_works_end_to_end(self) -> None:
        """Unix-socket SSH forwarding supports preview and capture cleanly."""
        sock_path = self.root / "camera.sock"
        server = _UnixHTTPServer(sock_path, self.access_key, self.jpeg)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            script = _write_private(
                self.root / "unix_hook.py",
                "def should_capture(ctx): return True\n",
            )
            cfg = HookConfig(
                script=script,
                upstream=f"unix://{sock_path}",
                token_file=self.token_file,
                cooldown_seconds=0.0,
            )
            with HookRunner(cfg) as runner:
                result = runner.evaluate_once()
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

        self.assertTrue(result.captured)
        self.assertEqual(result.files, ("unix-shot.jpg",))
        self.assertEqual(server.capture_count, 1)

    def test_truncated_jpeg_and_truncated_http_response_are_rejected(
        self,
    ) -> None:
        """Truncated JPEGs (missing EOI) and short HTTP bodies raise errors."""
        truncated_jpeg = self.jpeg[:-4]
        state_bad_jpeg = _SecurityCameraState(self.access_key, truncated_jpeg)
        with (
            _SecurityCameraServer(state_bad_jpeg) as server,
            CameraClient(server.upstream, self.access_key) as client,
            self.assertRaises(CameraApiError),
        ):
            client.fetch_preview(include_settings=False, timeout_seconds=5.0)

        state_short_http = _SecurityCameraState(self.access_key, self.jpeg)
        state_short_http.truncate_preview = True
        with (
            _SecurityCameraServer(state_short_http) as server,
            CameraClient(server.upstream, self.access_key) as client,
            self.assertRaises(CameraApiError),
        ):
            client.fetch_preview(include_settings=False, timeout_seconds=5.0)

    def test_ambiguous_capture_drop_starts_conservative_cooldown(self) -> None:
        """Dropped capture response raises AmbiguousCaptureError + cooldown."""
        script = _write_private(
            self.root / "always_true.py",
            "def should_capture(ctx): return True\n",
        )
        state = _SecurityCameraState(self.access_key, self.jpeg)
        state.drop_capture_connection = True
        with _SecurityCameraServer(state) as server:
            cfg = HookConfig(
                script=script,
                upstream=server.upstream,
                token_file=self.token_file,
                cooldown_seconds=60.0,
            )
            with HookRunner(cfg) as runner:
                with self.assertRaises(AmbiguousCaptureError):
                    runner.evaluate_once()
                next_tick = runner.evaluate_once()

        self.assertEqual(state.capture_requests, 1)
        self.assertFalse(next_tick.captured)
        self.assertTrue(next_tick.skipped_cooldown)

    def test_capture_requires_ok_true_alongside_files(self) -> None:
        """Capture response with ok=False is rejected even if files exist."""
        script = _write_private(
            self.root / "ok_check.py",
            "def should_capture(ctx): return True\n",
        )
        state = _SecurityCameraState(self.access_key, self.jpeg)
        state.capture_ok = False
        with _SecurityCameraServer(state) as server:
            cfg = HookConfig(
                script=script,
                upstream=server.upstream,
                token_file=self.token_file,
            )
            with (
                HookRunner(cfg) as runner,
                self.assertRaises(CameraApiError),
            ):
                runner.evaluate_once()

    def test_on_error_capture_does_not_bypass_preview_or_contract_errors(
        self,
    ) -> None:
        """on_error=capture still propagates preview and contract errors."""
        bad_return_script = _write_private(
            self.root / "bad_return.py",
            "def should_capture(ctx): return 'not-a-bool'\n",
        )
        state = _SecurityCameraState(self.access_key, self.jpeg)
        with _SecurityCameraServer(state) as server:
            cfg = HookConfig(
                script=bad_return_script,
                upstream=server.upstream,
                token_file=self.token_file,
                on_error="capture",
            )
            with (
                HookRunner(cfg) as runner,
                self.assertRaises(GateContractError),
            ):
                runner.evaluate_once()
            self.assertEqual(state.capture_requests, 0)

        good_script = _write_private(
            self.root / "good.py",
            "def should_capture(ctx): return True\n",
        )
        broken_preview_state = _SecurityCameraState(
            self.access_key, b"corrupt"
        )
        with _SecurityCameraServer(broken_preview_state) as server:
            cfg = HookConfig(
                script=good_script,
                upstream=server.upstream,
                token_file=self.token_file,
                on_error="capture",
            )
            with (
                HookRunner(cfg) as runner,
                self.assertRaises(CameraApiError),
            ):
                runner.evaluate_once()
            self.assertEqual(broken_preview_state.capture_requests, 0)

    def test_expired_preview_stops_busy_capture_retries(self) -> None:
        """Busy camera retries abort once approved frame exceeds max age."""
        script = _write_private(
            self.root / "slow_hook.py",
            (
                "import time\n"
                "def should_capture(ctx):\n"
                "    time.sleep(0.15)\n"
                "    return True\n"
            ),
        )
        state = _SecurityCameraState(self.access_key, self.jpeg)
        state.capture_transient_errors = [
            (HTTPStatus.CONFLICT, "Camera busy"),
            (HTTPStatus.CONFLICT, "Camera busy"),
        ]
        with _SecurityCameraServer(state) as server:
            cfg = HookConfig(
                script=script,
                upstream=server.upstream,
                token_file=self.token_file,
                max_preview_age_seconds=0.5,
            )
            with (
                HookRunner(cfg) as runner,
                self.assertRaises(CameraApiError) as ctx,
            ):
                runner.evaluate_once()
        self.assertIn("expired", str(ctx.exception).lower())

    def test_unsafe_existing_state_dir_is_rejected(self) -> None:
        """World-writable pre-existing state_dir is rejected before hook."""
        unsafe_state = self.root / "shared-state"
        unsafe_state.mkdir()
        unsafe_state.chmod(0o777)
        script = _write_private(
            self.root / "state_hook.py",
            "def should_capture(ctx): return False\n",
        )
        state = _SecurityCameraState(self.access_key, self.jpeg)
        with _SecurityCameraServer(state) as server:
            cfg = HookConfig(
                script=script,
                upstream=server.upstream,
                token_file=self.token_file,
                state_dir=unsafe_state,
            )
            with (
                HookRunner(cfg) as runner,
                self.assertRaises(GateLoadError),
            ):
                runner.evaluate_once()

    def test_bool_durations_and_cli_disabled_skip_import(self) -> None:
        """Boolean durations fail; disabled CLI once never imports script."""
        broken_script = _write_private(
            self.root / "broken.py",
            "raise RuntimeError('should not be imported when disabled')\n",
        )
        bool_cfg = _write_private(
            self.root / "bool_cfg.json",
            json.dumps(
                {
                    "script": broken_script.name,
                    "poll_interval_seconds": True,
                }
            ),
        )
        with self.assertRaises(GateLoadError):
            load_hook_config(bool_cfg)

        disabled_cfg = _write_private(
            self.root / "disabled_cfg.json",
            json.dumps(
                {
                    "script": broken_script.name,
                    "enabled": False,
                    "include_preview": False,
                }
            ),
        )
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        with redirect_stdout(stdout_buf), redirect_stderr(stderr_buf):
            code = cli_main(["once", "--config", str(disabled_cfg)])
        self.assertEqual(code, 0, stderr_buf.getvalue())
        parsed = _RESULT_ADAPTER.validate_json(stdout_buf.getvalue().strip())
        self.assertEqual(parsed.decision.reason, "hook disabled")

        stdout_live = io.StringIO()
        stderr_live = io.StringIO()
        with redirect_stdout(stdout_live), redirect_stderr(stderr_live):
            live_code = cli_main(
                ["test", "--config", str(disabled_cfg), "--live"]
            )
        self.assertEqual(live_code, 1)
        self.assertIn(
            "--live requires include_preview=true", stderr_live.getvalue()
        )

    def test_watch_applies_error_backoff_and_respects_stop_event(self) -> None:
        """Consecutive watch errors back off cleanly and honor stop_event."""
        script = _write_private(
            self.root / "fail_hook.py",
            "def should_capture(ctx): raise RuntimeError('transient')\n",
        )
        state = _SecurityCameraState(self.access_key, self.jpeg)
        stopper = threading.Event()
        with _SecurityCameraServer(state) as server:
            cfg = HookConfig(
                script=script,
                upstream=server.upstream,
                token_file=self.token_file,
                poll_interval_seconds=0.2,
            )
            started = time.monotonic()
            timer = threading.Timer(0.35, stopper.set)
            timer.start()
            try:
                with HookRunner(cfg) as runner:
                    runner.watch(stop_event=stopper)
            finally:
                timer.cancel()
        elapsed = time.monotonic() - started
        self.assertGreaterEqual(elapsed, 0.3)
        self.assertEqual(state.preview_requests, 1)


if __name__ == "__main__":
    unittest.main()
