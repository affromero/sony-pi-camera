"""Fast loopback HTTP client for the Pi camera API over an SSH tunnel."""

import base64
import binascii
import math
import time
from datetime import UTC, datetime
from http import HTTPStatus
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from types import TracebackType
from typing import Self
from urllib.parse import urlsplit

from pydantic import TypeAdapter, ValidationError

from camera.capture_hook.loader import CaptureHookError, validate_trusted_file
from camera.capture_hook.models import (
    AdviceInputPayload,
    CaptureRequestPayload,
    CaptureResponsePayload,
    PreviewSnapshot,
)

MAX_PREVIEW_BYTES = 3 * 1024 * 1024
USB_OPEN_TIMEOUT = (
    'Error: Custom { kind: Other, error: "USB session open failed (-10)" }'
)
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_JPEG_SOI = b"\xff\xd8"
_RETRY_SLEEP_SECONDS = 2.0
_DEFAULT_HTTP_PORT = 80

_ADVICE_ADAPTER = TypeAdapter(AdviceInputPayload)
_CAPTURE_REQ_ADAPTER = TypeAdapter(CaptureRequestPayload)
_CAPTURE_RESP_ADAPTER = TypeAdapter(CaptureResponsePayload)


class CameraApiError(CaptureHookError):
    """Raised when the Pi camera API rejects or fails a request."""


def parse_loopback_upstream(upstream: str) -> tuple[str, int, str]:
    """Validate an ``http://`` loopback upstream URL for tunnel safety.

    Args:
        upstream: Base URL such as ``http://127.0.0.1:8765``.

    Returns:
        Tuple of ``(host, port, origin)`` for ``HTTPConnection``.

    Raises:
        CameraApiError: If the URL is not a plain loopback ``http://`` origin.
    """
    parsed = urlsplit(upstream)
    if parsed.scheme != "http":
        msg = (
            "Capture hook upstream must use http:// over an SSH loopback "
            f"tunnel, got scheme '{parsed.scheme}'"
        )
        raise CameraApiError(msg)
    if parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        msg = f"Upstream must be an origin without path or query: {upstream}"
        raise CameraApiError(msg)
    if parsed.username or parsed.password:
        msg = "Upstream must not embed credentials in the URL"
        raise CameraApiError(msg)
    host = parsed.hostname
    if host not in _LOOPBACK_HOSTS:
        msg = (
            "Refusing to send X-Camera-Token over non-loopback HTTP host "
            f"'{host}'; forward port 8765 over SSH to 127.0.0.1"
        )
        raise CameraApiError(msg)
    port = parsed.port or _DEFAULT_HTTP_PORT
    origin_host = f"[{host}]" if ":" in host else host
    return host, port, f"http://{origin_host}:{port}"


def load_camera_token(token_file: Path) -> str:
    """Read and validate the camera access key from disk.

    Args:
        token_file: Path to the camera access key file.

    Returns:
        Stripped non-empty camera access key.

    Raises:
        CameraApiError: If the token file is missing, unsafe, or empty.
    """
    resolved = validate_trusted_file(token_file, expected_suffix=None)
    try:
        token = resolved.read_text(encoding="utf-8").strip()
    except OSError as exc:
        msg = f"Unable to read camera token file {resolved}: {exc}"
        raise CameraApiError(msg) from exc
    if not token:
        msg = f"Camera token file is empty: {resolved}"
        raise CameraApiError(msg)
    return token


def validate_jpeg_bytes(data: bytes) -> bytes:
    """Ensure preview bytes are non-empty, bounded, and start with JPEG SOI."""
    if len(data) < len(_JPEG_SOI) or len(data) > MAX_PREVIEW_BYTES:
        msg = f"Preview size out of bounds ({len(data)} bytes)"
        raise CameraApiError(msg)
    if not data.startswith(_JPEG_SOI):
        msg = "Preview payload is not a valid JPEG"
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
    """Parse ``X-Magnification`` header into a finite float when present."""
    if raw is None:
        return None
    try:
        value = float(raw)
    except ValueError:
        return None
    return value if math.isfinite(value) else None


class CameraClient:
    """Keep-alive loopback HTTP client for preview and capture requests."""

    def __init__(self, upstream: str, token: str) -> None:
        """Initialize the client for a validated loopback camera upstream.

        Args:
            upstream: Loopback HTTP origin (for example
                ``http://127.0.0.1:8765``).
            token: Camera access key sent in ``X-Camera-Token``.
        """
        self._host, self._port, self._origin = parse_loopback_upstream(
            upstream
        )
        self._token = token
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

    def _connection(self, timeout_seconds: float) -> HTTPConnection:
        """Return an open HTTP connection configured with ``timeout``."""
        if self._conn is None:
            self._conn = HTTPConnection(
                self._host,
                self._port,
                timeout=timeout_seconds,
            )
            return self._conn
        self._conn.timeout = timeout_seconds
        if self._conn.sock is not None:
            self._conn.sock.settimeout(timeout_seconds)
        return self._conn

    def _reset_connection(self) -> None:
        """Drop a broken keep-alive socket before reconnecting."""
        self.close()

    def fetch_preview(
        self,
        *,
        include_settings: bool,
        timeout_seconds: float,
    ) -> PreviewSnapshot:
        """Fetch one live preview frame, retrying transient camera busy states.

        Args:
            include_settings: If ``True``, call ``/api/advice-input`` to fetch
                settings alongside the preview. If ``False``, call the faster
                ``/api/preview`` raw JPEG endpoint.
            timeout_seconds: Total time budget in seconds for this preview.

        Returns:
            ``PreviewSnapshot`` with raw JPEG bytes and capture timestamp.

        Raises:
            CameraApiError: If the preview fails or exceeds the budget.
        """
        deadline = time.monotonic() + timeout_seconds
        path = "/api/advice-input" if include_settings else "/api/preview"
        reconnected = False

        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                msg = f"Preview request timed out after {timeout_seconds:.1f}s"
                raise CameraApiError(msg)
            try:
                status, body, mag_header = self._get_bounded(path, remaining)
            except (OSError, HTTPException) as exc:
                self._reset_connection()
                if not reconnected and deadline - time.monotonic() > 0:
                    reconnected = True
                    continue
                msg = f"Preview request failed: {exc}"
                raise CameraApiError(msg) from exc

            if status == HTTPStatus.OK:
                captured_at = datetime.now(tz=UTC)
                if include_settings:
                    return self._decode_advice_preview(body, captured_at)
                return PreviewSnapshot(
                    preview_bytes=validate_jpeg_bytes(body),
                    captured_at=captured_at,
                    magnification=_parse_magnification_header(mag_header),
                    settings=None,
                )

            error_msg = _extract_error_message(body)
            if _is_retryable_camera_error(status, error_msg):
                sleep_for = min(
                    _RETRY_SLEEP_SECONDS,
                    deadline - time.monotonic(),
                )
                if sleep_for > 0:
                    time.sleep(sleep_for)
                    continue
            detail = error_msg or f"HTTP {status}"
            msg = f"Preview unavailable ({detail})"
            raise CameraApiError(msg)

    def _get_bounded(
        self,
        path: str,
        timeout_seconds: float,
    ) -> tuple[int, bytes, str | None]:
        """Issue one bounded ``GET`` request over the keep-alive connection."""
        conn = self._connection(timeout_seconds)
        conn.request(
            "GET",
            path,
            headers={
                "X-Camera-Token": self._token,
                "Connection": "keep-alive",
            },
        )
        response = conn.getresponse()
        body = response.read(MAX_PREVIEW_BYTES + 1)
        if len(body) > MAX_PREVIEW_BYTES:
            self._reset_connection()
            msg = f"Camera response for {path} exceeded {MAX_PREVIEW_BYTES}B"
            raise CameraApiError(msg)
        mag_header = response.getheader("X-Magnification")
        if response.will_close:
            self._reset_connection()
        return response.status, body, mag_header

    def _decode_advice_preview(
        self,
        body: bytes,
        captured_at: datetime,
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
            magnification=payload.magnification,
            settings=payload.settings,
        )

    def trigger_capture(
        self,
        *,
        scheduled: bool,
        trigger_micros: int | None,
        timeout_seconds: float,
        retry_budget_seconds: float = 60.0,
    ) -> tuple[str, ...]:
        """Trigger one still capture on the Pi camera service.

        Retries only explicit ``409`` busy and pre-shutter USB open timeout
        responses. Never retries after an ambiguous transport failure.

        Args:
            scheduled: If ``True``, call ``/api/capture/scheduled``.
            trigger_micros: Microsecond startup timestamp for scheduled shots.
            timeout_seconds: Socket timeout for the capture HTTP request.
            retry_budget_seconds: Time budget for pre-shutter busy retries.

        Returns:
            Saved photo filenames reported by the Pi.

        Raises:
            CameraApiError: If capture fails or retries are exhausted.
        """
        path = "/api/capture/scheduled" if scheduled else "/api/capture"
        body_bytes = _CAPTURE_REQ_ADAPTER.dump_json(
            CaptureRequestPayload(trigger_micros=trigger_micros),
            by_alias=True,
        )
        retry_deadline = time.monotonic() + retry_budget_seconds

        while True:
            self._reset_connection()
            conn = HTTPConnection(
                self._host,
                self._port,
                timeout=timeout_seconds,
            )
            try:
                conn.request(
                    "POST",
                    path,
                    body=body_bytes,
                    headers={
                        "Content-Type": "application/json",
                        "Origin": self._origin,
                        "X-Camera-Token": self._token,
                    },
                )
                response = conn.getresponse()
                raw = response.read(MAX_PREVIEW_BYTES)
                status = response.status
            except (OSError, HTTPException) as exc:
                msg = (
                    "Capture transport failed after request dispatch "
                    f"(not retrying to avoid duplicate exposure): {exc}"
                )
                raise CameraApiError(msg) from exc
            finally:
                conn.close()

            try:
                parsed = _CAPTURE_RESP_ADAPTER.validate_json(raw)
            except ValidationError as exc:
                msg = f"Invalid capture response (HTTP {status}): {exc}"
                raise CameraApiError(msg) from exc

            if status == HTTPStatus.OK and parsed.files:
                return parsed.files

            error_msg = parsed.error or f"Capture failed (HTTP {status})"
            if not _is_retryable_camera_error(status, error_msg):
                raise CameraApiError(error_msg)

            sleep_for = min(
                _RETRY_SLEEP_SECONDS,
                retry_deadline - time.monotonic(),
            )
            if sleep_for <= 0:
                msg = f"{error_msg}. Capture retries exhausted."
                raise CameraApiError(msg)
            time.sleep(sleep_for)
