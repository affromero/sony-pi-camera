"""Pydantic dataclass contracts for companion-host capture hooks."""

from datetime import datetime
from pathlib import Path
from typing import Literal, Self

from pydantic import ConfigDict, Field, field_validator, model_validator
from pydantic.dataclasses import dataclass

FROZEN_CONFIG = ConfigDict(
    frozen=True,
    extra="forbid",
    populate_by_name=True,
)
STRICT_FROZEN_CONFIG = ConfigDict(
    frozen=True,
    extra="forbid",
    strict=True,
)
API_PAYLOAD_CONFIG = ConfigDict(
    frozen=True,
    extra="ignore",
    populate_by_name=True,
)

SettingName = Literal[
    "iso",
    "shutterspeed",
    "f-number",
    "exposurecompensation",
    "whitebalance",
]
OnErrorPolicy = Literal["skip", "capture"]
AdviceStatus = Literal["not_run", "disabled", "ok", "unavailable"]


@dataclass(config=FROZEN_CONFIG)
class CameraSetting:
    """Single camera setting reported by the Pi camera service."""

    current: str
    readonly: bool = True
    choices: tuple[str, ...] = ()


@dataclass(config=API_PAYLOAD_CONFIG)
class CameraSettings:
    """Camera exposure and mode snapshot from ``/api/advice-input``."""

    mode: str
    iso: CameraSetting | None = None
    shutterspeed: CameraSetting | None = None
    f_number: CameraSetting | None = Field(default=None, alias="f-number")
    exposurecompensation: CameraSetting | None = None
    whitebalance: CameraSetting | None = None


@dataclass(config=FROZEN_CONFIG)
class AdviceSuggestion:
    """Single setting suggestion returned by the AI advisor."""

    setting: SettingName
    current: str
    suggested: str
    reason: str


@dataclass(config=FROZEN_CONFIG)
class AiAdvice:
    """Structured advice payload produced by the AI advisor."""

    assessment: str
    suggestions: tuple[AdviceSuggestion, ...] = ()


@dataclass(config=API_PAYLOAD_CONFIG)
class AdviceInputPayload:
    """JSON payload returned by ``GET /api/advice-input``."""

    jpeg: str
    settings: CameraSettings
    magnification: float


@dataclass(config=API_PAYLOAD_CONFIG)
class CaptureRequestPayload:
    """JSON body posted to ``/api/capture`` or ``/api/capture/scheduled``."""

    trigger_micros: int | None = Field(
        default=None,
        serialization_alias="triggerMicros",
    )


@dataclass(config=API_PAYLOAD_CONFIG)
class CaptureResponsePayload:
    """JSON response body returned by capture endpoints."""

    ok: bool = False
    files: tuple[str, ...] = ()
    error: str | None = None


@dataclass(config=FROZEN_CONFIG)
class PreviewSnapshot:
    """Preview frame and optional settings fetched from the Pi."""

    preview_bytes: bytes
    captured_at: datetime
    magnification: float | None = None
    settings: CameraSettings | None = None


@dataclass(config=FROZEN_CONFIG)
class CaptureContext:
    """Immutable input passed to a capture hook function or class."""

    triggered_at: datetime
    scheduled: bool
    schema_version: Literal[1] = 1
    preview_bytes: bytes | None = None
    preview_path: Path | None = None
    preview_captured_at: datetime | None = None
    settings: CameraSettings | None = None
    magnification: float | None = None
    advice: AiAdvice | None = None
    advice_status: AdviceStatus = "not_run"
    last_capture_at: datetime | None = None
    state_dir: Path | None = None


@dataclass(config=STRICT_FROZEN_CONFIG)
class CaptureDecision:
    """Validated boolean capture decision and optional log reason."""

    capture: bool
    reason: str | None = Field(default=None, max_length=280)


@dataclass(config=FROZEN_CONFIG)
class CaptureResult:
    """Outcome of one hook evaluation and optional shutter request."""

    captured: bool
    decision: CaptureDecision
    files: tuple[str, ...] = ()
    skipped_cooldown: bool = False
    elapsed_ms: float = 0.0
    error: str | None = None


@dataclass(config=FROZEN_CONFIG)
class HookConfig:
    """Configuration for the companion-host capture hook runner."""

    script: Path
    enabled: bool = True
    symbol: str | None = None
    gate_config_file: Path | None = None
    upstream: str = "http://127.0.0.1:8765"
    token_file: Path = Path("~/.config/sony-pi-camera/camera-token")
    state_dir: Path | None = None
    include_preview: bool = True
    include_settings: bool = False
    write_preview_file: bool = False
    scheduled_capture: bool = False
    poll_interval_seconds: float = Field(default=2.0, gt=0.0, le=3600.0)
    cooldown_seconds: float = Field(default=10.0, ge=0.0, le=86400.0)
    max_preview_age_seconds: float = Field(default=15.0, gt=0.0, le=300.0)
    preview_timeout_seconds: float = Field(default=20.0, gt=0.0, le=60.0)
    capture_timeout_seconds: float = Field(default=240.0, gt=0.0, le=300.0)
    on_error: OnErrorPolicy = "skip"

    @field_validator("symbol")
    @classmethod
    def _validate_symbol(cls, value: str | None) -> str | None:
        """Reject blank or non-identifier symbol names."""
        if value is None:
            return None
        if not value.isidentifier():
            msg = "symbol must be a valid Python identifier"
            raise ValueError(msg)
        return value

    @model_validator(mode="after")
    def _validate_preview_flags(self) -> Self:
        """Reject settings or file preview options when preview is disabled."""
        if not self.include_preview and (
            self.include_settings or self.write_preview_file
        ):
            msg = (
                "include_settings and write_preview_file require "
                "include_preview=True"
            )
            raise ValueError(msg)
        return self
