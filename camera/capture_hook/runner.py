"""Single-flight companion-host runner for Python capture hooks."""

import logging
import tempfile
import threading
import time
from contextlib import nullcontext
from datetime import UTC, datetime
from pathlib import Path
from types import TracebackType
from typing import Self

from camera.capture_hook.client import (
    CameraApiError,
    CameraClient,
    load_camera_token,
    validate_jpeg_bytes,
)
from camera.capture_hook.loader import (
    CaptureHookError,
    LoadedGate,
    load_gate,
)
from camera.capture_hook.models import (
    CaptureContext,
    CaptureDecision,
    CaptureResult,
    HookConfig,
    PreviewSnapshot,
)

LOGGER = logging.getLogger(__name__)
_PRIVATE_DIR_MODE = 0o700
_PRIVATE_FILE_MODE = 0o600


class HookRunner:
    """Coordinate preview fetching, warm gate evaluation, and shutter capture.

    Keeps the loaded ``CaptureGate`` warm in memory and enforces single-flight
    execution, preview freshness checks, and capture cooldowns.
    """

    def __init__(
        self,
        config: HookConfig,
        *,
        client: CameraClient | None = None,
        gate: LoadedGate | None = None,
    ) -> None:
        """Create a runner with a loaded gate and optional injected client.

        Args:
            config: Validated hook configuration.
            client: Optional pre-built ``CameraClient`` (primarily for tests).
            gate: Optional pre-loaded ``LoadedGate`` (primarily for tests).
        """
        self._config = config
        self._gate = gate if gate is not None else load_gate(config)
        self._owns_gate = gate is None
        self._client = client
        self._owns_client = client is None
        self._lock = threading.Lock()
        self._last_capture_at: datetime | None = None
        self._last_capture_monotonic: float | None = None

    @property
    def gate_name(self) -> str:
        """Return the resolved Python symbol name for the loaded gate."""
        return self._gate.name

    def close(self) -> None:
        """Release owned HTTP connections and close the loaded gate."""
        if self._owns_client and self._client is not None:
            self._client.close()
            self._client = None
        if self._owns_gate:
            self._gate.close()

    def __enter__(self) -> Self:
        """Enter context manager and return this runner."""
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        """Close owned resources on context exit."""
        self.close()

    def _require_client(self) -> CameraClient:
        """Lazily initialize the loopback HTTP client when live I/O is used."""
        if self._client is None:
            token = load_camera_token(self._config.token_file)
            self._client = CameraClient(self._config.upstream, token)
            self._owns_client = True
        return self._client

    def _in_cooldown(self) -> bool:
        """Return True if a recent capture is still within cooldown."""
        if self._config.cooldown_seconds <= 0:
            return False
        if self._last_capture_monotonic is None:
            return False
        elapsed = time.monotonic() - self._last_capture_monotonic
        return elapsed < self._config.cooldown_seconds

    def _ensure_state_dir(self, *, dry_run: bool) -> Path | None:
        """Create and return the hook's persistent state directory if set."""
        if dry_run or self._config.state_dir is None:
            return None
        state_dir = self._config.state_dir
        state_dir.mkdir(parents=True, exist_ok=True, mode=_PRIVATE_DIR_MODE)
        return state_dir

    def _fetch_snapshot(
        self,
        *,
        image_path: Path | None,
    ) -> PreviewSnapshot | None:
        """Fetch live preview from the Pi or load a local dry-run image."""
        if image_path is not None:
            try:
                raw = image_path.expanduser().resolve(strict=True).read_bytes()
            except OSError as exc:
                msg = f"Unable to read test image {image_path}: {exc}"
                raise CaptureHookError(msg) from exc
            return PreviewSnapshot(
                preview_bytes=validate_jpeg_bytes(raw),
                captured_at=datetime.now(tz=UTC),
                magnification=1.0,
                settings=None,
            )
        if not self._config.include_preview:
            return None
        return self._require_client().fetch_preview(
            include_settings=self._config.include_settings,
            timeout_seconds=self._config.preview_timeout_seconds,
        )

    def _evaluate_gate(
        self,
        snapshot: PreviewSnapshot | None,
        triggered_at: datetime,
        *,
        dry_run: bool,
    ) -> CaptureDecision:
        """Construct ``CaptureContext`` and invoke the loaded gate."""
        needs_temp_dir = dry_run or (
            snapshot is not None and self._config.write_preview_file
        )
        temp_ctx = (
            tempfile.TemporaryDirectory(prefix="sony-pi-hook-")
            if needs_temp_dir
            else nullcontext(None)
        )
        with temp_ctx as temp_root:
            preview_path: Path | None = None
            state_dir = self._ensure_state_dir(dry_run=dry_run)
            if temp_root is not None:
                root_path = Path(temp_root)
                root_path.chmod(_PRIVATE_DIR_MODE)
                if dry_run:
                    state_dir = root_path / "state"
                    state_dir.mkdir(mode=_PRIVATE_DIR_MODE)
                if snapshot is not None and self._config.write_preview_file:
                    preview_path = root_path / "preview.jpg"
                    preview_path.write_bytes(snapshot.preview_bytes)
                    preview_path.chmod(_PRIVATE_FILE_MODE)

            ctx = CaptureContext(
                triggered_at=triggered_at,
                scheduled=self._config.scheduled_capture,
                preview_bytes=(
                    snapshot.preview_bytes if snapshot is not None else None
                ),
                preview_path=preview_path,
                preview_captured_at=(
                    snapshot.captured_at if snapshot is not None else None
                ),
                settings=snapshot.settings if snapshot is not None else None,
                magnification=(
                    snapshot.magnification if snapshot is not None else None
                ),
                advice=None,
                advice_status="disabled",
                last_capture_at=self._last_capture_at,
                state_dir=state_dir,
            )
            return self._gate.should_capture(ctx)

    def _check_freshness(self, snapshot: PreviewSnapshot | None) -> None:
        """Reject stale previews before issuing a shutter capture."""
        if snapshot is None:
            return
        age_seconds = (
            datetime.now(tz=UTC) - snapshot.captured_at
        ).total_seconds()
        if age_seconds > self._config.max_preview_age_seconds:
            msg = (
                f"Preview is stale ({age_seconds:.1f}s > "
                f"{self._config.max_preview_age_seconds:.1f}s)"
            )
            raise CaptureHookError(msg)

    def evaluate_once(
        self,
        *,
        dry_run: bool = False,
        image_path: Path | None = None,
    ) -> CaptureResult:
        """Run one single-flight evaluation cycle and optionally capture.

        Args:
            dry_run: If ``True``, run with an isolated temp ``state_dir`` and
                never call the camera's capture endpoint.
            image_path: Optional local JPEG file used instead of a live Pi
                preview (intended for ``dry_run`` testing).

        Returns:
            ``CaptureResult`` describing the decision, files, and timing.

        Raises:
            CaptureHookError: On fatal hook or camera error when
                ``on_error == "skip"`` (or on any error during ``dry_run``).
        """
        with self._lock:
            started = time.monotonic()
            triggered_at = datetime.now(tz=UTC)
            trigger_micros = (
                time.time_ns() // 1000
                if self._config.scheduled_capture
                else None
            )

            if not dry_run and not self._config.enabled:
                return CaptureResult(
                    captured=False,
                    decision=CaptureDecision(
                        capture=False,
                        reason="hook disabled",
                    ),
                    elapsed_ms=_elapsed_ms(started),
                )

            if not dry_run and self._in_cooldown():
                return CaptureResult(
                    captured=False,
                    decision=CaptureDecision(
                        capture=False,
                        reason="cooldown active",
                    ),
                    skipped_cooldown=True,
                    elapsed_ms=_elapsed_ms(started),
                )

            snapshot: PreviewSnapshot | None = None
            error_text: str | None = None
            try:
                snapshot = self._fetch_snapshot(image_path=image_path)
                decision = self._evaluate_gate(
                    snapshot,
                    triggered_at,
                    dry_run=dry_run,
                )
            except Exception as exc:
                if dry_run or self._config.on_error == "skip":
                    if isinstance(exc, CaptureHookError):
                        raise
                    msg = f"Hook '{self._gate.name}' raised {exc}"
                    raise CaptureHookError(msg) from exc
                error_text = str(exc)
                LOGGER.warning(
                    "Hook '%s' failed (%s); capturing due to on_error=capture",
                    self._gate.name,
                    error_text,
                )
                decision = CaptureDecision(
                    capture=True,
                    reason="fallback capture after hook error",
                )

            if dry_run or not decision.capture:
                return CaptureResult(
                    captured=False,
                    decision=decision,
                    elapsed_ms=_elapsed_ms(started),
                    error=error_text,
                )

            if error_text is None:
                self._check_freshness(snapshot)

            files = self._require_client().trigger_capture(
                scheduled=self._config.scheduled_capture,
                trigger_micros=trigger_micros,
                timeout_seconds=self._config.capture_timeout_seconds,
            )
            self._last_capture_at = datetime.now(tz=UTC)
            self._last_capture_monotonic = time.monotonic()
            return CaptureResult(
                captured=True,
                decision=decision,
                files=files,
                elapsed_ms=_elapsed_ms(started),
                error=error_text,
            )

    def watch(
        self,
        *,
        stop_event: threading.Event | None = None,
        max_ticks: int | None = None,
    ) -> None:
        """Continuously poll previews and fire captures when the gate approves.

        Args:
            stop_event: Optional event set to terminate the watch loop cleanly.
            max_ticks: Optional maximum number of poll cycles (for tests).
        """
        stopper = stop_event if stop_event is not None else threading.Event()
        ticks = 0
        while not stopper.is_set():
            if max_ticks is not None and ticks >= max_ticks:
                break
            tick_start = time.monotonic()
            ticks += 1
            try:
                result = self.evaluate_once()
                if result.captured:
                    LOGGER.info(
                        "Captured %s (%s, %.0f ms)",
                        ", ".join(result.files),
                        result.decision.reason or "approved",
                        result.elapsed_ms,
                    )
                elif result.skipped_cooldown:
                    LOGGER.debug("Skipped tick during cooldown")
                else:
                    LOGGER.debug(
                        "Skipped capture (%s, %.0f ms)",
                        result.decision.reason or "declined",
                        result.elapsed_ms,
                    )
            except (CaptureHookError, CameraApiError):
                LOGGER.exception("Capture hook tick failed")

            if max_ticks is not None and ticks >= max_ticks:
                break
            wait_for = self._config.poll_interval_seconds - (
                time.monotonic() - tick_start
            )
            if wait_for > 0:
                stopper.wait(wait_for)


def _elapsed_ms(started_monotonic: float) -> float:
    """Return elapsed milliseconds since ``started_monotonic``."""
    return round((time.monotonic() - started_monotonic) * 1000.0, 2)
