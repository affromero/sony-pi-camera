"""Fast loopback/Unix-socket HTTP client for the Pi camera API."""

import base64
import binascii
import math
import re
import socket
import stat
import threading
import time
from datetime import UTC, datetime
from http import HTTPStatus
from http.client import HTTPConnection, HTTPException, HTTPResponse
from pathlib import Path
from types import TracebackType
from typing import Self
from urllib.parse import urlsplit

from pydantic import ConfigDict, TypeAdapter, ValidationError
from pydantic.dataclasses import dataclass

from camera.capture_hook.loader import (
    CaptureHookError,
    read_trusted_file_bytes,
    validate_trusted_directory,
)
from camera.capture_hook.models import (
    AdviceInputPayload,
    CaptureRequestPayload,
    CaptureResponsePayload,
    PreviewSnapshot,
)

MAX_PREVIEW_BYTES = 3 * 1024 * 1024
MAX_TOKEN_BYTES = 4096
USB_OPEN_TIMEOUT = (
    'Error: Custom { kind: Other, error: "USB session open failed (-10)" }'
)
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost"})
_TOKEN_RE = re.compile(r"^[A-Za-z0-9._~+/=-]{1,1024}$")
_JPEG_SOI = b"\xff\xd8"
_JPEG_EOI = b"\xff\xd9"
_READ_CHUNK_BYTES = 64 * 1024
_RETRY_SLEEP_SECONDS = 2.0
_MIN_PORT = 1
_MAX_PORT = 65535
_DEFAULT_CAMERA_PORT = 8765

_ADVICE_ADAPTER = TypeAdapter(AdviceInputPayload)
_CAPTURE_REQ_ADAPTER = TypeAdapter(CaptureRequestPayload)
_CAPTURE_RESP_ADAPTER = TypeAdapter(CaptureResponsePayload)


class CameraApiError(CaptureHookError):
    """Raised when the Pi camera API rejects or fails a request."""


class AmbiguousCaptureError(CameraApiError):
    """Raised when transport fails after capture dispatch (uncertain shot)."""


@dataclass(config=ConfigDict(frozen=True, extra="forbid"))
class UpstreamEndpoint:
    """Parsed loopback TCP or Unix domain socket camera endpoint."""

    origin: str
    host: str | None = None
    port: int | None = None
    unix_socket: Path | None = None


class _UnixHTTPConnection(HTTPConnection):
    """``HTTPConnection`` subclass communicating over a local Unix socket."""

    def __init__(self, socket_path: Path, timeout: float) -> None:
        super().__init__("127.0.0.1", _DEFAULT_CAMERA_PORT, timeout=timeout)
        self._socket_path = socket_path

    def connect(self) -> None:
        """Connect to the validated Unix domain socket."""
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        try:
            sock.connect(str(self._socket_path))
        except OSError:
            sock.close()
            raise
        self.sock = sock


def _validate_unix_socket(socket_path: Path) -> Path:
    """Ensure a Unix socket sits in a trusted user-owned directory."""
    expanded = socket_path.expanduser()
    parent_dir = validate_trusted_directory(expanded.parent)
    canonical = parent_dir / expanded.name
    try:
        sock_stat = canonical.lstat()
    except OSError as exc:
        msg = f"Unix socket does not exist: {canonical}"
        raise CameraApiError(msg) from exc
    if not stat.S_ISSOCK(sock_stat.st_mode):
        msg = f"Upstream path is not a Unix socket: {canonical}"
        raise CameraApiError(msg)
    return canonical


def parse_loopback_upstream(upstream: str) -> UpstreamEndpoint:
    """Validate an ``http://`` loopback or ``unix://`` upstream endpoint.

    Args:
        upstream: Origin such as ``http://127.0.0.1:8765`` or
            ``unix:///path/to/camera.sock``.

    Returns:
        Validated ``UpstreamEndpoint``.

    Raises:
        CameraApiError: If the upstream is malformed or non-local.
    """
    try:
        parsed = urlsplit(upstream)
    except ValueError as exc:
        msg = "Malformed camera upstream URL"
        raise CameraApiError(msg) from exc

    if parsed.username is not None or parsed.password is not None:
        msg = "Upstream must not embed credentials in the URL"
        raise CameraApiError(msg)

    if parsed.scheme == "unix":
        if parsed.netloc or parsed.query or parsed.fragment or not parsed.path:
            msg = "Unix upstream must be formatted as unix:///path/to/sock"
            raise CameraApiError(msg)
        sock_path = _validate_unix_socket(Path(parsed.path))
        return UpstreamEndpoint(
            origin="http://127.0.0.1:8765",
            unix_socket=sock_path,
        )

    if parsed.scheme != "http":
        msg = (
            "Capture hook upstream must use http:// loopback or unix:// "
            f"socket, got scheme '{parsed.scheme}'"
        )
        raise CameraApiError(msg)
    if parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        msg = "Upstream must be a plain origin without path, query, or hash"
        raise CameraApiError(msg)

    host = parsed.hostname
    if host not in _LOOPBACK_HOSTS:
        msg = (
            "Refusing to send X-Camera-Token over non-loopback HTTP host; "
            "forward port 8765 over SSH to 127.0.0.1 or a Unix socket"
        )
        raise CameraApiError(msg)

    try:
        port = parsed.port
    except ValueError as exc:
        msg = "Invalid port in camera upstream URL"
        raise CameraApiError(msg) from exc

    if port is None or not (_MIN_PORT <= port <= _MAX_PORT):
        msg = (
            "Upstream http:// origin must specify an explicit port in "
            f"{_MIN_PORT}..{_MAX_PORT}"
        )
        raise CameraApiError(msg)

    return UpstreamEndpoint(
        origin=f"http://{host}:{port}",
        host=host,
        port=port,
    )


def validate_camera_token(token: str) -> str:
    """Validate that a camera token contains only safe ASCII header chars."""
    if not _TOKEN_RE.fullmatch(token):
        msg = (
            "Camera access token contains invalid characters or length "
            "(value redacted)"
        )
        raise CameraApiError(msg)
    return token


def load_camera_token(token_file: Path) -> str:
    """Read and validate an owner-only (``0600``) camera access key file.

    Args:
        token_file: Path to the camera access key file.

    Returns:
        Validated camera access key string.

    Raises:
        CameraApiError: If the token file is missing, too permissive, or
            contains an invalid token.
    """
    resolved, raw_bytes = read_trusted_file_bytes(
        token_file,
        expected_suffix=None,
        max_bytes=MAX_TOKEN_BYTES,
        require_owner_only=True,
    )
    try:
        token = raw_bytes.decode("utf-8").strip()
    except UnicodeDecodeError as exc:
        msg = f"Camera token file is not valid UTF-8: {resolved}"
        raise CameraApiError(msg) from exc
    return validate_camera_token(token)


def validate_jpeg_bytes(data: bytes) -> bytes:
    """Ensure preview bytes are bounded and have valid JPEG SOI/EOI markers."""
    min_len = len(_JPEG_SOI) + len(_JPEG_EOI)
    if len(data) < min_len or len(data) > MAX_PREVIEW_BYTES:
        msg = f"Preview size out of bounds ({len(data)} bytes)"
        raise CameraApiError(msg)
    if not data.startswith(_JPEG_SOI) or not data.endswith(_JPEG_EOI):
        msg = "Preview payload is truncated or not a valid JPEG"
        raise CameraApiError(msg)
    return data


def _extract_error_message(body: bytes) -> str:
    """Parse an error message from a camera API JSON response if present."""
    if not body:
        return ""
    try:
        payload = _CAPTURE_RESP_ADAPTER.validate_json(body)
    except ValidationError:
        return ""
    return payload.error or ""


def _is_retryable_camera_error(status: int, error_message: str) -> bool:
    """Return True when the camera is busy or USB session open timed out."""
    if status == HTTPStatus.CONFLICT:
        return True
    return (
        status == HTTPStatus.SERVICE_UNAVAILABLE
        and error_message == USB_OPEN_TIMEOUT
    )


def _parse_magnification_header(raw: str | None) -> float | None:
    """Parse ``X-Magnification`` header into a finite positive float."""
    if raw is None:
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    return value if math.isfinite(value) and value > 0.0 else None


def _sleep_interruptible(
    seconds: float,
    stop_event: threading.Event | None,
) -> bool:
    """Sleep up to ``seconds``; return ``False`` if interrupted by stop."""
    if seconds <= 0:
        return True
    if stop_event is None:
        time.sleep(seconds)
        return True
    return not stop_event.wait(seconds)


def _read_bounded_response(
    response: HTTPResponse,
    conn: HTTPConnection,
    *,
    max_bytes: int,
    deadline: float,
) -> bytes:
    """Read a complete HTTP response within ``max_bytes`` and ``deadline``."""
    raw_len = response.getheader("Content-Length")
    declared_len: int | None = None
    if raw_len is not None:
        try:
            declared_len = int(raw_len.strip())
        except ValueError as exc:
            msg = "Camera returned invalid Content-Length header"
            raise CameraApiError(msg) from exc
        if declared_len < 0 or declared_len > max_bytes:
            msg = f"Camera response Content-Length out of bounds: {raw_len}"
            raise CameraApiError(msg)

    chunks: list[bytes] = []
    total = 0
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            msg = "Timed out while reading camera response body"
            raise CameraApiError(msg)
        if conn.sock is not None:
            conn.sock.settimeout(remaining)
        to_read = min(_READ_CHUNK_BYTES, max_bytes - total + 1)
        chunk = response.read(to_read)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            msg = f"Camera response exceeded {max_bytes} byte limit"
            raise CameraApiError(msg)
        chunks.append(chunk)

    body = b"".join(chunks)
    if declared_len is not None and len(body) != declared_len:
        msg = (
            f"Truncated camera response: got {len(body)} of "
            f"{declared_len} bytes"
        )
        raise CameraApiError(msg)
    return body


class CameraClient:
    """Keep-alive loopback/Unix HTTP client for preview and capture calls."""

    def __init__(self, upstream: str, token: str) -> None:
        """Initialize the client for a validated local camera upstream.

        Args:
            upstream: Loopback ``http://`` origin or ``unix://`` socket URI.
            token: Validated camera access key sent in ``X-Camera-Token``.
        """
        self._endpoint = parse_loopback_upstream(upstream)
        self._token = validate_camera_token(token)
        self._conn: HTTPConnection | None = None

    def close(self) -> None:
        """Close any open keep-alive HTTP connection."""
        if self._conn is not None:
            self._conn.close()
            self._conn = None

    def __enter__(self) -> Self:
        """Enter context manager and return this client."""
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        """Close the HTTP connection on context exit."""
        self.close()

    def _new_connection(self, timeout_seconds: float) -> HTTPConnection:
        """Create a fresh TCP loopback or Unix-socket HTTP connection."""
        if self._endpoint.unix_socket is not None:
            return _UnixHTTPConnection(
                self._endpoint.unix_socket,
                timeout=timeout_seconds,
            )
        if self._endpoint.host is None or self._endpoint.port is None:
            msg = "Camera endpoint is missing host or port"
            raise CameraApiError(msg)
        return HTTPConnection(
            self._endpoint.host,
            self._endpoint.port,
            timeout=timeout_seconds,
        )

    def _connection(self, timeout_seconds: float) -> HTTPConnection:
        """Return an open keep-alive connection with updated socket timeout."""
        if self._conn is None:
            self._conn = self._new_connection(timeout_seconds)
            return self._conn
        self._conn.timeout = timeout_seconds
        if self._conn.sock is not None:
            self._conn.sock.settimeout(timeout_seconds)
        return self._conn

    def _reset_connection(self) -> None:
        """Drop a broken or unsynchronized keep-alive socket."""
        self.close()

    def fetch_preview(
        self,
        *,
        include_settings: bool,
        timeout_seconds: float,
        stop_event: threading.Event | None = None,
    ) -> PreviewSnapshot:
        """Fetch one live preview frame, retrying transient camera busy states.

        Args:
            include_settings: If ``True``, call ``/api/advice-input`` to fetch
                settings alongside the preview. If ``False``, call the faster
                ``/api/preview`` raw JPEG endpoint.
            timeout_seconds: Total monotonic budget in seconds for this fetch.
            stop_event: Optional event allowing shutdown to interrupt retries.

        Returns:
            ``PreviewSnapshot`` with raw JPEG bytes and conservative monotonic
            acquisition timestamp.

        Raises:
            CameraApiError: If the preview fails, times out, or is interrupted.
        """
        deadline = time.monotonic() + timeout_seconds
        path = "/api/advice-input" if include_settings else "/api/preview"
        reconnected = False

        while True:
            request_monotonic = _check_preview_deadline(
                deadline,
                timeout_seconds,
                stop_event,
            )
            try:
                status, body, mag_header = self._get_bounded(path, deadline)
            except CameraApiError:
                self._reset_connection()
                raise
            except (OSError, HTTPException) as exc:
                self._reset_connection()
                if not reconnected and deadline - time.monotonic() > 0:
                    reconnected = True
                    continue
                msg = f"Preview request failed: {exc}"
                raise CameraApiError(msg) from exc

            if status == HTTPStatus.OK:
                return self._build_preview_snapshot(
                    body=body,
                    mag_header=mag_header,
                    request_monotonic=request_monotonic,
                    include_settings=include_settings,
                )

            _wait_retry_or_raise(
                status=status,
                body=body,
                deadline=deadline,
                stop_event=stop_event,
                label="Preview unavailable",
            )

    def _build_preview_snapshot(
        self,
        *,
        body: bytes,
        mag_header: str | None,
        request_monotonic: float,
        include_settings: bool,
    ) -> PreviewSnapshot:
        """Convert a ``200 OK`` preview body into a ``PreviewSnapshot``."""
        captured_at = datetime.now(tz=UTC)
        if include_settings:
            return self._decode_advice_preview(
                body,
                captured_at,
                request_monotonic,
            )
        return PreviewSnapshot(
            preview_bytes=validate_jpeg_bytes(body),
            captured_at=captured_at,
            captured_monotonic=request_monotonic,
            magnification=_parse_magnification_header(mag_header),
            settings=None,
        )

    def _get_bounded(
        self,
        path: str,
        deadline: float,
    ) -> tuple[int, bytes, str | None]:
        """Issue one bounded ``GET`` request enforced by ``deadline``."""
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            msg = f"Preview deadline expired before {path}"
            raise CameraApiError(msg)
        conn = self._connection(remaining)
        conn.request(
            "GET",
            path,
            headers={
                "X-Camera-Token": self._token,
                "Connection": "keep-alive",
            },
        )
        response = conn.getresponse()
        body = _read_bounded_response(
            response,
            conn,
            max_bytes=MAX_PREVIEW_BYTES,
            deadline=deadline,
        )
        mag_header = response.getheader("X-Magnification")
        if response.will_close:
            self._reset_connection()
        return response.status, body, mag_header

    def _decode_advice_preview(
        self,
        body: bytes,
        captured_at: datetime,
        captured_monotonic: float,
    ) -> PreviewSnapshot:
        """Validate ``/api/advice-input`` JSON and decode its preview JPEG."""
        try:
            payload = _ADVICE_ADAPTER.validate_json(body)
        except ValidationError as exc:
            msg = f"Invalid /api/advice-input response: {exc}"
            raise CameraApiError(msg) from exc
        try:
            jpeg_bytes = base64.b64decode(payload.jpeg, validate=True)
        except (binascii.Error, ValueError) as exc:
            msg = "Invalid base64 preview in /api/advice-input"
            raise CameraApiError(msg) from exc
        return PreviewSnapshot(
            preview_bytes=validate_jpeg_bytes(jpeg_bytes),
            captured_at=captured_at,
            captured_monotonic=captured_monotonic,
            magnification=payload.magnification,
            settings=payload.settings,
        )

    def _post_capture_once(
        self,
        path: str,
        body_bytes: bytes,
        timeout_seconds: float,
    ) -> tuple[int, CaptureResponsePayload]:
        """Dispatch one capture POST and parse its bounded JSON response."""
        self._reset_connection()
        conn = self._new_connection(timeout_seconds)
        response_deadline = time.monotonic() + timeout_seconds
        try:
            conn.request(
                "POST",
                path,
                body=body_bytes,
                headers={
                    "Content-Type": "application/json",
                    "Origin": self._endpoint.origin,
                    "X-Camera-Token": self._token,
                },
            )
            response = conn.getresponse()
            raw = _read_bounded_response(
                response,
                conn,
                max_bytes=MAX_PREVIEW_BYTES,
                deadline=response_deadline,
            )
            status = response.status
        except (OSError, HTTPException, CameraApiError) as exc:
            msg = (
                "Capture transport failed after request dispatch "
                f"(not retrying to avoid duplicate exposure): {exc}"
            )
            raise AmbiguousCaptureError(msg) from exc
        finally:
            conn.close()

        try:
            parsed = _CAPTURE_RESP_ADAPTER.validate_json(raw)
        except ValidationError as exc:
            msg = f"Invalid capture response (HTTP {status}): {exc}"
            raise AmbiguousCaptureError(msg) from exc
        return status, parsed

    def trigger_capture(
        self,
        *,
        scheduled: bool,
        trigger_micros: int | None,
        timeout_seconds: float,
        freshness_deadline: float | None = None,
        stop_event: threading.Event | None = None,
    ) -> tuple[str, ...]:
        """Trigger one still capture on the Pi camera service.

        Retries only explicit ``409`` busy and pre-shutter USB open timeout
        responses while retry and preview freshness deadlines remain valid.
        Raises ``AmbiguousCaptureError`` if transport fails after dispatch.

        Args:
            scheduled: If ``True``, call ``/api/capture/scheduled``.
            trigger_micros: Microsecond startup timestamp for scheduled shots.
            timeout_seconds: Total HTTP timeout for each capture dispatch.
            freshness_deadline: Optional monotonic deadline after which the
                approved preview is too stale to capture.
            stop_event: Optional event allowing shutdown to interrupt retries.

        Returns:
            Saved photo filenames reported by the Pi.

        Raises:
            AmbiguousCaptureError: If transport fails after request dispatch.
            CameraApiError: If capture is rejected, stale, or retries expire.
        """
        path = "/api/capture/scheduled" if scheduled else "/api/capture"
        body_bytes = _CAPTURE_REQ_ADAPTER.dump_json(
            CaptureRequestPayload(trigger_micros=trigger_micros),
            by_alias=True,
        )
        retry_deadline = time.monotonic() + 60.0
        dispatch_deadline = (
            min(retry_deadline, freshness_deadline)
            if freshness_deadline is not None
            else retry_deadline
        )

        while True:
            _check_dispatch_deadline(
                dispatch_deadline,
                freshness_deadline,
                stop_event,
            )
            status, parsed = self._post_capture_once(
                path,
                body_bytes,
                timeout_seconds,
            )
            if status == HTTPStatus.OK and parsed.ok and parsed.files:
                return parsed.files

            error_msg = parsed.error or f"Capture failed (HTTP {status})"
            if not _is_retryable_camera_error(status, error_msg):
                raise CameraApiError(error_msg)

            remaining = dispatch_deadline - time.monotonic()
            if remaining <= 0:
                msg = f"{error_msg}. Capture window expired."
                raise CameraApiError(msg)
            sleep_for = min(_RETRY_SLEEP_SECONDS, remaining)
            if not _sleep_interruptible(sleep_for, stop_event):
                msg = "Capture retry interrupted by shutdown"
                raise CameraApiError(msg)


def _check_preview_deadline(
    deadline: float,
    timeout_seconds: float,
    stop_event: threading.Event | None,
) -> float:
    """Return current monotonic timestamp or raise if preview budget ended."""
    if stop_event is not None and stop_event.is_set():
        msg = "Preview fetch interrupted by shutdown"
        raise CameraApiError(msg)
    now = time.monotonic()
    if deadline - now <= 0:
        msg = f"Preview request timed out after {timeout_seconds:.1f}s"
        raise CameraApiError(msg)
    return now


def _check_dispatch_deadline(
    dispatch_deadline: float,
    freshness_deadline: float | None,
    stop_event: threading.Event | None,
) -> None:
    """Ensure shutdown has not fired and dispatch window has not expired."""
    if stop_event is not None and stop_event.is_set():
        msg = "Capture interrupted by shutdown before dispatch"
        raise CameraApiError(msg)
    now = time.monotonic()
    if now >= dispatch_deadline:
        if freshness_deadline is not None and now >= freshness_deadline:
            msg = "Approved preview expired before capture dispatch"
        else:
            msg = "Capture retries exhausted before dispatch"
        raise CameraApiError(msg)


def _wait_retry_or_raise(
    *,
    status: int,
    body: bytes,
    deadline: float,
    stop_event: threading.Event | None,
    label: str,
) -> None:
    """Sleep before retrying a transient error, or raise ``CameraApiError``."""
    error_msg = _extract_error_message(body)
    if _is_retryable_camera_error(status, error_msg):
        sleep_for = min(_RETRY_SLEEP_SECONDS, deadline - time.monotonic())
        if sleep_for > 0:
            if not _sleep_interruptible(sleep_for, stop_event):
                msg = f"{label} (interrupted by shutdown)"
                raise CameraApiError(msg)
            return
    detail = error_msg or f"HTTP {status}"
    msg = f"{label} ({detail})"
    raise CameraApiError(msg)
