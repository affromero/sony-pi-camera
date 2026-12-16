"""Companion-host Python capture hook package for Sony Pi Camera."""

from camera.capture_hook.client import (
    CameraApiError,
    CameraClient,
    load_camera_token,
    parse_loopback_upstream,
)
from camera.capture_hook.loader import (
    CaptureGateProtocol,
    CaptureHookError,
    GateContractError,
    GateLoadError,
    LoadedGate,
    load_gate,
    load_hook_config,
    normalize_decision,
)
from camera.capture_hook.models import (
    AdviceInputPayload,
    AdviceStatus,
    AdviceSuggestion,
    AiAdvice,
    CameraSetting,
    CameraSettings,
    CaptureContext,
    CaptureDecision,
    CaptureResult,
    HookConfig,
    OnErrorPolicy,
    PreviewSnapshot,
)
from camera.capture_hook.runner import HookRunner

__all__ = [
    "AdviceInputPayload",
    "AdviceStatus",
    "AdviceSuggestion",
    "AiAdvice",
    "CameraApiError",
    "CameraClient",
    "CameraSetting",
    "CameraSettings",
    "CaptureContext",
    "CaptureDecision",
    "CaptureGateProtocol",
    "CaptureHookError",
    "CaptureResult",
    "GateContractError",
    "GateLoadError",
    "HookConfig",
    "HookRunner",
    "LoadedGate",
    "OnErrorPolicy",
    "PreviewSnapshot",
    "load_camera_token",
    "load_gate",
    "load_hook_config",
    "normalize_decision",
    "parse_loopback_upstream",
]
