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
    MAX_PREVIEW_BYTES,
    AmbiguousCaptureError,
    CameraApiError,
    CameraClient,
    load_camera_token,
    validate_jpeg_bytes,
)
from camera.capture_hook.loader import (
    CaptureHookError,
    GateContractError,
    LoadedGate,
    ensure_trusted_directory,
    load_gate,
    read_bounded_regular_file,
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
_MAX_BACKOFF_SECONDS = 30.0
_MAX_BACKOFF_SHIFT = 5


class HookRunner:
    """Coordinate preview fetching, warm gate evaluation, and shutter capture.

    Keeps the loaded ``CaptureGate`` warm in memory and enforces single-flight
    execution, monotonic preview freshness, and capture cooldowns.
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
        self._cooldown_started_monotonic: float | None = None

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
        """Lazily initialize the local HTTP client when live I/O is needed."""
        if self._client is None:
            token = load_camera_token(self._config.token_file)
            self._client = CameraClient(self._config.upstream, token)
            self._owns_client = True
        return self._client

    def _in_cooldown(self) -> bool:
        """Return True if a recent or ambiguous capture is in cooldown."""
        if self._config.cooldown_seconds <= 0:
            return False
        if self._cooldown_started_monotonic is None:
            return False
        elapsed = time.monotonic() - self._cooldown_started_monotonic
        return elapsed < self._config.cooldown_seconds

    def _ensure_state_dir(self, *, dry_run: bool) -> Path | None:
        """Validate or create the hook's private persistent state directory."""
        if dry_run or self._config.state_dir is None:
            return None
        return ensure_trusted_directory(self._config.state_dir)

    def _fetch_snapshot(
        self,
        *,
        image_path: Path | None,
        stop_event: threading.Event | None,
    ) -> PreviewSnapshot | None:
        """Fetch live preview from the Pi or load a bounded local image."""
        if image_path is not None:
            raw = read_bounded_regular_file(
                image_path,
                max_bytes=MAX_PREVIEW_BYTES,
            )
            return PreviewSnapshot(
                preview_bytes=validate_jpeg_bytes(raw),
                captured_at=datetime.now(tz=UTC),
                captured_monotonic=time.monotonic(),
                magnification=1.0,
                settings=None,
            )
        if not self._config.include_preview:
            return None
        return self._require_client().fetch_preview(
            include_settings=self._config.include_settings,
            timeout_seconds=self._config.preview_timeout_seconds,
            stop_event=stop_event,
        )

    def _run_gate_with_policy(
        self,
        ctx: CaptureContext,
        *,
        dry_run: bool,
    ) -> tuple[CaptureDecision, str | None]:
        """Invoke the gate and apply ``on_error`` only to runtime crashes."""
        try:
            return self._gate.should_capture(ctx), None
        except GateContractError:
            raise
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
            return (
                CaptureDecision(
                    capture=True,
                    reason="fallback capture after hook error",
                ),
                error_text,
            )

    def _evaluate_gate(
        self,
        snapshot: PreviewSnapshot | None,
        triggered_at: datetime,
        *,
        dry_run: bool,
    ) -> tuple[CaptureDecision, str | None]:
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
            return self._run_gate_with_policy(ctx, dry_run=dry_run)

    def _freshness_deadline(
        self,
        snapshot: PreviewSnapshot | None,
    ) -> float | None:
        """Compute and verify the monotonic freshness deadline for a frame."""
        if snapshot is None:
            return None
        deadline = (
            snapshot.captured_monotonic + self._config.max_preview_age_seconds
        )
        age = time.monotonic() - snapshot.captured_monotonic
        if age > self._config.max_preview_age_seconds:
            msg = (
                f"Preview is stale ({age:.1f}s > "
                f"{self._config.max_preview_age_seconds:.1f}s)"
            )
            raise CaptureHookError(msg)
        return deadline

    def evaluate_once(
        self,
        *,
        dry_run: bool = False,
        image_path: Path | None = None,
        stop_event: threading.Event | None = None,
    ) -> CaptureResult:
        """Run one single-flight evaluation cycle and optionally capture.

        Args:
            dry_run: If ``True``, run with an isolated temp ``state_dir`` and
                never call the camera's capture endpoint.
            image_path: Optional local JPEG file used instead of a live Pi
                preview (intended for ``dry_run`` testing).
            stop_event: Optional event to interrupt camera retry waits.

        Returns:
            ``CaptureResult`` describing the decision, files, and timing.

        Raises:
            AmbiguousCaptureError: If capture transport fails after dispatch.
            CaptureHookError: On preview, contract, freshness, or hook errors.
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

            snapshot = self._fetch_snapshot(
                image_path=image_path,
                stop_event=stop_event,
            )
            decision, error_text = self._evaluate_gate(
                snapshot,
                triggered_at,
                dry_run=dry_run,
            )

            if dry_run or not decision.capture:
                return CaptureResult(
                    captured=False,
                    decision=decision,
                    elapsed_ms=_elapsed_ms(started),
                    error=error_text,
                )

            freshness_deadline = self._freshness_deadline(snapshot)

            try:
                files = self._require_client().trigger_capture(
                    scheduled=self._config.scheduled_capture,
                    trigger_micros=trigger_micros,
                    timeout_seconds=self._config.capture_timeout_seconds,
                    freshness_deadline=freshness_deadline,
                    stop_event=stop_event,
                )
            except AmbiguousCaptureError:
                self._cooldown_started_monotonic = time.monotonic()
                raise

            self._last_capture_at = datetime.now(tz=UTC)
            self._cooldown_started_monotonic = time.monotonic()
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

        Applies capped exponential backoff on consecutive failures to avoid
        hammering the camera or flooding logs.

        Args:
            stop_event: Optional event set to terminate the watch loop cleanly.
            max_ticks: Optional maximum number of poll cycles (for tests).
        """
        if not self._config.enabled:
            LOGGER.info("Capture hook is disabled; watch exiting")
            return

        stopper = stop_event if stop_event is not None else threading.Event()
        ticks = 0
        consecutive_errors = 0

        while not stopper.is_set():
            if max_ticks is not None and ticks >= max_ticks:
                break
            tick_start = time.monotonic()
            ticks += 1
            try:
                result = self.evaluate_once(stop_event=stopper)
                consecutive_errors = 0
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
            except (CaptureHookError, CameraApiError) as exc:
                consecutive_errors += 1
                LOGGER.warning(
                    "Capture hook tick failed (%d consecutive): %s",
                    consecutive_errors,
                    exc,
                )

            if max_ticks is not None and ticks >= max_ticks:
                break
            wait_for = self._next_wait_seconds(tick_start, consecutive_errors)
            if wait_for > 0:
                stopper.wait(wait_for)

    def _next_wait_seconds(
        self,
        tick_start: float,
        consecutive_errors: int,
    ) -> float:
        """Compute the delay before the next watch tick."""
        if consecutive_errors > 0:
            shift = min(consecutive_errors - 1, _MAX_BACKOFF_SHIFT)
            base = max(self._config.poll_interval_seconds, 1.0)
            return min(_MAX_BACKOFF_SECONDS, base * (2**shift))
        return max(
            0.0,
            self._config.poll_interval_seconds
            - (time.monotonic() - tick_start),
        )


def _elapsed_ms(started_monotonic: float) -> float:
    """Return elapsed milliseconds since ``started_monotonic``."""
    return round((time.monotonic() - started_monotonic) * 1000.0, 2)
