"""Behavioral tests for the companion-host Python capture hook package."""

import base64
import io
import json
import stat
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Self, cast

from PIL import Image
from pydantic import TypeAdapter

from camera.capture_hook import (
    CameraApiError,
    CameraClient,
    CaptureDecision,
    CaptureHookError,
    CaptureResult,
    GateContractError,
    GateLoadError,
    HookConfig,
    HookRunner,
    load_gate,
    load_hook_config,
    normalize_decision,
    parse_loopback_upstream,
)
from camera.capture_hook.cli import main as cli_main
from camera.capture_hook.client import USB_OPEN_TIMEOUT

_RESULT_ADAPTER = TypeAdapter(CaptureResult)
_OWNER_FILE_MODE = 0o600
_OWNER_DIR_MODE = 0o700


def _make_jpeg_bytes(color: tuple[int, int, int] = (120, 180, 90)) -> bytes:
    """Create a small valid RGB JPEG image in memory."""
    buf = io.BytesIO()
    Image.new("RGB", (32, 24), color=color).save(buf, format="JPEG")
    return buf.getvalue()


class FakeCameraState:
    """Shared mutable state for the loopback HTTP fake camera server."""

    def __init__(self, token: str, preview_jpeg: bytes) -> None:
        """Initialize fake server state with token and preview JPEG bytes."""
        self.token = token
        self.preview_jpeg = preview_jpeg
        self.preview_requests = 0
        self.advice_requests = 0
        self.capture_requests = 0
        self.scheduled_capture_requests = 0
        self.preview_transient_errors: list[tuple[int, str]] = []
        self.capture_transient_errors: list[tuple[int, str]] = []
        self.captured_files: tuple[str, ...] = (
            "20261215-200000-abc12345.jpg",
        )
        self.drop_capture_connection = False
        self.capture_ok = True
        self.truncate_preview = False


class _FakeHTTPServer(ThreadingHTTPServer):
    """Loopback test server carrying typed fake camera state."""

    def __init__(
        self,
        address: tuple[str, int],
        state: FakeCameraState,
    ) -> None:
        super().__init__(address, _FakeCameraHandler)
        self.camera_state = state


class _FakeCameraHandler(BaseHTTPRequestHandler):
    """Minimal HTTP handler mimicking Sony Pi Camera preview and capture."""

    protocol_version = "HTTP/1.1"

    @property
    def _state(self) -> FakeCameraState:
        return cast(_FakeHTTPServer, self.server).camera_state

    def _send_json(self, status: int, payload: object) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _authorized(self) -> bool:
        return self.headers.get("X-Camera-Token") == self._state.token

    def _send_preview(self) -> None:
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
        self.send_header("X-Magnification", "2.5")
        self.end_headers()
        self.wfile.write(data)

    def _send_advice_input(self) -> None:
        self._state.advice_requests += 1
        self._send_json(
            HTTPStatus.OK,
            {
                "jpeg": base64.b64encode(self._state.preview_jpeg).decode(
                    "ascii"
                ),
                "magnification": 1.0,
                "settings": {
                    "mode": "M",
                    "iso": {
                        "current": "400",
                        "readonly": False,
                        "choices": ["100", "400", "800"],
                    },
                    "f-number": {
                        "current": "f/2.8",
                        "readonly": False,
                        "choices": ["f/1.4", "f/2.8"],
                    },
                },
            },
        )

    def do_GET(self) -> None:
        """Serve fake preview and advice-input endpoints."""
        if not self._authorized():
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Unauthorized"})
            return
        if self._state.preview_transient_errors:
            status, error = self._state.preview_transient_errors.pop(0)
            self._send_json(status, {"error": error})
            return
        if self.path == "/api/preview":
            self._send_preview()
            return
        if self.path == "/api/advice-input":
            self._send_advice_input()
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def do_POST(self) -> None:
        """Serve fake capture and scheduled capture endpoints."""
        length = int(self.headers.get("Content-Length", "0"))
        _ = self.rfile.read(length)
        if not self._authorized():
            self._send_json(HTTPStatus.FORBIDDEN, {"error": "Unauthorized"})
            return
        if self._state.capture_transient_errors:
            status, error = self._state.capture_transient_errors.pop(0)
            self._send_json(status, {"error": error})
            return
        if self._state.drop_capture_connection:
            self._state.capture_requests += 1
            self.close_connection = True
            return
        if self.path == "/api/capture":
            self._state.capture_requests += 1
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": self._state.capture_ok,
                    "files": list(self._state.captured_files),
                },
            )
            return
        if self.path == "/api/capture/scheduled":
            self._state.scheduled_capture_requests += 1
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": self._state.capture_ok,
                    "files": list(self._state.captured_files),
                },
            )
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def log_request(
        self,
        code: int | str = "-",
        size: int | str = "-",
    ) -> None:
        """Silence request logs during unit tests."""
        _ = (code, size)


class FakeCameraServer:
    """Context manager running a loopback fake Sony Pi Camera HTTP server."""

    def __init__(self, state: FakeCameraState) -> None:
        """Create a loopback HTTP server wrapper for ``state``."""
        self.state = state
        self._server: _FakeHTTPServer | None = None
        self._thread: threading.Thread | None = None

    @property
    def upstream(self) -> str:
        """Return the loopback HTTP origin of the running test server."""
        if self._server is None:
            msg = "Server is not running"
            raise RuntimeError(msg)
        return f"http://127.0.0.1:{self._server.server_port}"

    def __enter__(self) -> Self:
        """Start the background HTTP server on an ephemeral loopback port."""
        self._server = _FakeHTTPServer(("127.0.0.1", 0), self.state)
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
        """Stop the background server and close its socket."""
        _ = (exc_type, exc, tb)
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
        if self._thread is not None:
            self._thread.join(timeout=5)


def _write_private_file(path: Path, content: str) -> Path:
    """Write a text file with owner-only read/write permissions."""
    path.write_text(content, encoding="utf-8")
    path.chmod(_OWNER_FILE_MODE)
    return path


class CaptureHookTest(unittest.TestCase):
    """End-to-end behavioral tests for capture hook contracts and runtime."""

    def setUp(self) -> None:
        """Create an isolated private directory and sample JPEG for tests."""
        self._tmp = tempfile.TemporaryDirectory(prefix="capture-hook-test-")
        self.root = Path(self._tmp.name)
        self.root.chmod(_OWNER_DIR_MODE)
        self.access_key = "local-fixture-key"
        self.token_file = _write_private_file(
            self.root / "camera-token",
            self.access_key + "\n",
        )
        self.jpeg = _make_jpeg_bytes()

    def tearDown(self) -> None:
        """Remove temporary test directory."""
        self._tmp.cleanup()

    def _write_config(
        self,
        *,
        script: Path,
        upstream: str,
        extra_json: str = "",
    ) -> Path:
        """Write a valid ``capture-hook.json`` file in the test workspace."""
        body = (
            "{\n"
            f'  "script": "{script.name}",\n'
            f'  "upstream": "{upstream}",\n'
            f'  "token_file": "{self.token_file}"'
            f"{extra_json}\n"
            "}\n"
        )
        return _write_private_file(self.root / "capture-hook.json", body)

    def test_function_hook_triggers_capture_on_true_and_skips_on_false(
        self,
    ) -> None:
        """Function returning True captures; returning False skips capture."""
        script = _write_private_file(
            self.root / "fn_hook.py",
            (
                "from camera.capture_hook import CaptureContext\n"
                "def should_capture(ctx: CaptureContext) -> bool:\n"
                "    return ctx.preview_bytes is not None and "
                "ctx.magnification == 2.5\n"
            ),
        )
        state = FakeCameraState(self.access_key, self.jpeg)
        with FakeCameraServer(state) as server:
            cfg = HookConfig(
                script=script,
                upstream=server.upstream,
                token_file=self.token_file,
                cooldown_seconds=0.0,
            )
            with HookRunner(cfg) as runner:
                result = runner.evaluate_once()
        self.assertTrue(result.captured)
        self.assertEqual(result.files, state.captured_files)
        self.assertEqual(state.preview_requests, 1)
        self.assertEqual(state.capture_requests, 1)

        false_script = _write_private_file(
            self.root / "false_hook.py",
            (
                "from camera.capture_hook import ("
                "CaptureContext, CaptureDecision)\n"
                "def should_capture(ctx: CaptureContext) -> CaptureDecision:\n"
                "    _ = ctx\n"
                "    return CaptureDecision(\n"
                '        capture=False, reason="dark\\n0"\n'
                "    )\n"
            ),
        )
        state_skip = FakeCameraState(self.access_key, self.jpeg)
        with FakeCameraServer(state_skip) as server:
            cfg = HookConfig(
                script=false_script,
                upstream=server.upstream,
                token_file=self.token_file,
            )
            with HookRunner(cfg) as runner:
                result = runner.evaluate_once()
        self.assertFalse(result.captured)
        self.assertEqual(result.decision.reason, "dark 0")
        self.assertEqual(state_skip.capture_requests, 0)

    def test_stateful_class_loads_typed_config_once_and_closes_on_exit(
        self,
    ) -> None:
        """CaptureGate class instantiates once across ticks and calls close."""
        marker = self.root / "closed.txt"
        script = _write_private_file(
            self.root / "class_hook.py",
            (
                "from __future__ import annotations\n"
                "from pathlib import Path\n"
                "from pydantic import ConfigDict\n"
                "from pydantic.dataclasses import dataclass\n"
                "from camera.capture_hook import (\n"
                "    CaptureContext, CaptureDecision)\n"
                "\n"
                "@dataclass(config=ConfigDict(frozen=True, extra='forbid'))\n"
                "class GateCfg:\n"
                "    trigger_on_call: int\n"
                "    close_marker: Path\n"
                "\n"
                "class CaptureGate:\n"
                "    inits = 0\n"
                "    def __init__(self, *, config: GateCfg) -> None:\n"
                "        CaptureGate.inits += 1\n"
                "        self.config = config\n"
                "        self.calls = 0\n"
                "    def should_capture(\n"
                "        self, ctx: CaptureContext\n"
                "    ) -> CaptureDecision:\n"
                "        _ = ctx\n"
                "        self.calls += 1\n"
                "        fire = self.calls == self.config.trigger_on_call\n"
                "        return CaptureDecision(\n"
                "            capture=fire,\n"
                "            reason=f'call={self.calls},inits={self.inits}',\n"
                "        )\n"
                "    def close(self) -> None:\n"
                "        self.config.close_marker.write_text(\n"
                "            f'closed:{self.calls}', encoding='utf-8'\n"
                "        )\n"
            ),
        )
        gate_cfg_path = _write_private_file(
            self.root / "bird-gate.json",
            json.dumps({"trigger_on_call": 2, "close_marker": str(marker)}),
        )
        state = FakeCameraState(self.access_key, self.jpeg)
        with FakeCameraServer(state) as server:
            cfg = HookConfig(
                script=script,
                gate_config_file=gate_cfg_path,
                upstream=server.upstream,
                token_file=self.token_file,
                poll_interval_seconds=0.2,
                cooldown_seconds=0.0,
            )
            before_modules = set(sys.modules)
            with HookRunner(cfg) as runner:
                runner.watch(max_ticks=2)
            self.assertEqual(
                set(sys.modules) - before_modules,
                set(),
            )

        self.assertEqual(state.preview_requests, 2)
        self.assertEqual(state.capture_requests, 1)
        self.assertEqual(marker.read_text(encoding="utf-8"), "closed:2")

    def test_loader_rejects_raw_dict_config_annotation_on_gate_class(
        self,
    ) -> None:
        """Gate class __init__ must use a Pydantic dataclass, never dict."""
        script = _write_private_file(
            self.root / "dict_gate.py",
            (
                "from camera.capture_hook import CaptureContext\n"
                "class CaptureGate:\n"
                "    def __init__(self, config: dict[str, str]) -> None:\n"
                "        self.config = config\n"
                "    def should_capture(self, ctx: CaptureContext) -> bool:\n"
                "        _ = ctx\n"
                "        return True\n"
            ),
        )
        cfg = HookConfig(script=script, token_file=self.token_file)
        with self.assertRaises(GateLoadError) as ctx:
            load_gate(cfg)
        self.assertIn("pydantic.dataclasses.dataclass", str(ctx.exception))

    def test_loader_rejects_group_or_world_writable_script(self) -> None:
        """Writable-by-others hook scripts are rejected before import."""
        script = self.root / "unsafe.py"
        script.write_text(
            "def should_capture(ctx): return True\n", encoding="utf-8"
        )
        script.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IWOTH)
        cfg = HookConfig(script=script, token_file=self.token_file)
        with self.assertRaises(GateLoadError):
            load_gate(cfg)

    def test_client_rejects_non_loopback_http_upstream(self) -> None:
        """Refuse sending camera tokens over non-loopback plain HTTP."""
        with self.assertRaises(CameraApiError):
            parse_loopback_upstream("http://192.168.4.111:8765")
        with self.assertRaises(CameraApiError):
            parse_loopback_upstream("https://127.0.0.1:8765")

    def test_include_settings_parses_camera_settings_and_retries_transient(
        self,
    ) -> None:
        """Advice-input mode retries busy/USB timeout and parses f-number."""
        script = _write_private_file(
            self.root / "settings_hook.py",
            (
                "from camera.capture_hook import CaptureContext\n"
                "def should_capture(ctx: CaptureContext) -> bool:\n"
                "    return (\n"
                "        ctx.settings is not None\n"
                "        and ctx.settings.mode == 'M'\n"
                "        and ctx.settings.f_number is not None\n"
                "        and ctx.settings.f_number.current == 'f/2.8'\n"
                "        and ctx.preview_path is not None\n"
                "        and ctx.preview_path.is_file()\n"
                "    )\n"
            ),
        )
        state = FakeCameraState(self.access_key, self.jpeg)
        state.preview_transient_errors = [
            (HTTPStatus.CONFLICT, "Camera busy"),
            (HTTPStatus.SERVICE_UNAVAILABLE, USB_OPEN_TIMEOUT),
        ]
        state.capture_transient_errors = [
            (HTTPStatus.CONFLICT, "Camera busy"),
        ]
        with FakeCameraServer(state) as server:
            cfg = HookConfig(
                script=script,
                upstream=server.upstream,
                token_file=self.token_file,
                include_settings=True,
                write_preview_file=True,
                scheduled_capture=True,
                cooldown_seconds=60.0,
            )
            with HookRunner(cfg) as runner:
                first = runner.evaluate_once()
                second = runner.evaluate_once()

        self.assertTrue(first.captured)
        self.assertEqual(state.advice_requests, 1)
        self.assertEqual(state.scheduled_capture_requests, 1)
        self.assertFalse(second.captured)
        self.assertTrue(second.skipped_cooldown)

    def test_on_error_policy_skip_fails_and_capture_falls_back(self) -> None:
        """on_error=skip raises without shooting; on_error=capture shoots."""
        script = _write_private_file(
            self.root / "boom_hook.py",
            (
                "from camera.capture_hook import CaptureContext\n"
                "def should_capture(ctx: CaptureContext) -> bool:\n"
                "    _ = ctx\n"
                "    raise ValueError('detector crashed')\n"
            ),
        )
        state = FakeCameraState(self.access_key, self.jpeg)
        with FakeCameraServer(state) as server:
            skip_cfg = HookConfig(
                script=script,
                upstream=server.upstream,
                token_file=self.token_file,
                on_error="skip",
            )
            with (
                HookRunner(skip_cfg) as runner,
                self.assertRaises(CaptureHookError),
            ):
                runner.evaluate_once()
            self.assertEqual(state.capture_requests, 0)

            capture_cfg = HookConfig(
                script=script,
                upstream=server.upstream,
                token_file=self.token_file,
                on_error="capture",
            )
            with HookRunner(capture_cfg) as runner:
                result = runner.evaluate_once()
            self.assertTrue(result.captured)
            self.assertIsNotNone(result.error)
            self.assertEqual(state.capture_requests, 1)

    def test_normalize_decision_rejects_non_bool_and_numpy_bool_hint(
        self,
    ) -> None:
        """Strict contract rejects truthy ints/strings and numpy-like bool_."""
        self.assertEqual(
            normalize_decision(raw=True),
            CaptureDecision(capture=True),
        )
        for invalid in (None, 1, 0, "true", {"capture": True}):
            with self.assertRaises(GateContractError):
                normalize_decision(invalid)

        numpy_bool_type = type("bool_", (), {})
        with self.assertRaises(GateContractError) as ctx:
            normalize_decision(numpy_bool_type())
        self.assertIn("numpy.bool_", str(ctx.exception))

    def test_cli_test_dry_run_isolates_state_and_never_captures(self) -> None:
        """CLI test --image runs even when disabled and never calls capture."""
        prod_state = self.root / "prod-state"
        prod_state.mkdir(mode=_OWNER_DIR_MODE)
        script = _write_private_file(
            self.root / "dry_hook.py",
            (
                "from camera.capture_hook import (\n"
                "    CaptureContext, CaptureDecision)\n"
                "def should_capture(ctx: CaptureContext) -> CaptureDecision:\n"
                "    print('noisy debug line that must not corrupt json')\n"
                "    assert ctx.state_dir is not None\n"
                "    (ctx.state_dir / 'seen.txt').write_text('1')\n"
                "    return CaptureDecision(capture=True, reason='ok')\n"
            ),
        )
        sample = self.root / "sample.jpg"
        sample.write_bytes(self.jpeg)
        cfg_file = self._write_config(
            script=script,
            upstream="http://127.0.0.1:8765",
            extra_json=(
                f',\n  "enabled": false,\n  "state_dir": "{prod_state}"'
            ),
        )

        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        with redirect_stdout(stdout_buf), redirect_stderr(stderr_buf):
            code = cli_main(
                ["test", "--config", str(cfg_file), "--image", str(sample)]
            )

        self.assertEqual(code, 0, stderr_buf.getvalue())
        parsed = _RESULT_ADAPTER.validate_json(stdout_buf.getvalue().strip())
        self.assertFalse(parsed.captured)
        self.assertTrue(parsed.decision.capture)
        self.assertEqual(parsed.decision.reason, "ok")
        self.assertEqual(list(prod_state.iterdir()), [])

    def test_config_rejects_unknown_keys_and_invalid_preview_flags(
        self,
    ) -> None:
        """HookConfig enforces extra='forbid' and preview flag invariants."""
        script = _write_private_file(
            self.root / "noop.py",
            "def should_capture(ctx): return False\n",
        )
        bad_cfg = _write_private_file(
            self.root / "bad.json",
            json.dumps({"script": script.name, "unknown_key": 123}),
        )
        with self.assertRaises(GateLoadError):
            load_hook_config(bad_cfg)

        inconsistent_cfg = _write_private_file(
            self.root / "inconsistent.json",
            json.dumps(
                {
                    "script": script.name,
                    "include_preview": False,
                    "include_settings": True,
                }
            ),
        )
        with self.assertRaises(GateLoadError):
            load_hook_config(inconsistent_cfg)

    def test_camera_client_validates_jpeg_magic_bytes(self) -> None:
        """Non-JPEG preview payloads fail loudly as CameraApiError."""
        state = FakeCameraState(self.access_key, b"not-a-jpeg")
        with (
            FakeCameraServer(state) as server,
            CameraClient(server.upstream, self.access_key) as client,
            self.assertRaises(CameraApiError),
        ):
            client.fetch_preview(include_settings=False, timeout_seconds=5.0)


if __name__ == "__main__":
    unittest.main()
