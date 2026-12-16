"""Trusted module loader and strict decision validator for capture hooks."""

import importlib.util
import inspect
import os
import re
import stat
from collections.abc import Callable
from pathlib import Path
from types import TracebackType
from typing import Protocol, Self, cast, get_type_hints

from pydantic import ConfigDict, TypeAdapter, ValidationError
from pydantic.dataclasses import dataclass, is_pydantic_dataclass

from camera.capture_hook.models import (
    CaptureContext,
    CaptureDecision,
    HookConfig,
)

MAX_REASON_LENGTH = 280
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]+")
_NON_OWNER_WRITE_BITS = stat.S_IWGRP | stat.S_IWOTH


class CaptureHookError(RuntimeError):
    """Base error for capture hook loading, validation, and execution."""


class GateLoadError(CaptureHookError):
    """Raised when a hook script, config, or gate class cannot be loaded."""


class GateContractError(CaptureHookError):
    """Raised when a hook returns a value outside the decision contract."""


class CaptureGateProtocol(Protocol):
    """Protocol implemented by stateful capture gate classes."""

    def should_capture(
        self,
        ctx: CaptureContext,
    ) -> bool | CaptureDecision:
        """Return whether the camera should capture for this context."""
        ...

    def close(self) -> None:
        """Release models or resources held by the gate."""
        ...


GateCallback = Callable[[CaptureContext], object]
CloseCallback = Callable[[], None]


@dataclass(config=ConfigDict(frozen=True, arbitrary_types_allowed=True))
class LoadedGate:
    """Loaded hook callable plus optional lifecycle cleanup."""

    name: str
    evaluate: GateCallback
    closer: CloseCallback | None = None

    def should_capture(self, ctx: CaptureContext) -> CaptureDecision:
        """Invoke the gate and validate its returned capture decision."""
        return normalize_decision(self.evaluate(ctx))

    def close(self) -> None:
        """Close the underlying gate instance if it defines ``close()``."""
        if self.closer is not None:
            self.closer()

    def __enter__(self) -> Self:
        """Enter context manager and return this loaded gate."""
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        """Close the gate when leaving a ``with`` block."""
        self.close()


def validate_trusted_file(path: Path, *, expected_suffix: str | None) -> Path:
    """Verify a local file is user-owned and not group- or world-writable.

    Args:
        path: Candidate file path to resolve and inspect.
        expected_suffix: Required lowercase filename suffix, or ``None``.

    Returns:
        Resolved absolute path to the trusted regular file.

    Raises:
        GateLoadError: If the path is missing, non-regular, wrong suffix, or
            has unsafe ownership or write permissions.
    """
    try:
        resolved = path.expanduser().resolve(strict=True)
    except OSError as exc:
        msg = f"Hook file does not exist: {path}"
        raise GateLoadError(msg) from exc

    if not resolved.is_file():
        msg = f"Hook path must be a regular file: {resolved}"
        raise GateLoadError(msg)

    if (
        expected_suffix is not None
        and resolved.suffix.lower() != expected_suffix
    ):
        msg = f"Hook file must end with {expected_suffix}: {resolved}"
        raise GateLoadError(msg)

    euid = os.geteuid()
    file_stat = resolved.stat()
    parent_stat = resolved.parent.stat()

    if file_stat.st_uid != euid:
        msg = f"Hook file must be owned by current user: {resolved}"
        raise GateLoadError(msg)
    if file_stat.st_mode & _NON_OWNER_WRITE_BITS:
        msg = f"Hook file must not be group- or world-writable: {resolved}"
        raise GateLoadError(msg)
    if parent_stat.st_uid != euid:
        msg = (
            f"Hook directory must be owned by current user: {resolved.parent}"
        )
        raise GateLoadError(msg)
    if parent_stat.st_mode & _NON_OWNER_WRITE_BITS:
        msg = (
            "Hook directory must not be group- or world-writable: "
            f"{resolved.parent}"
        )
        raise GateLoadError(msg)
    return resolved


def load_hook_config(config_path: Path) -> HookConfig:
    """Load and validate a ``HookConfig`` JSON file.

    Args:
        config_path: Path to the JSON configuration file.

    Returns:
        Validated ``HookConfig`` with relative paths resolved against the
        configuration file's parent directory.

    Raises:
        GateLoadError: If the config file cannot be read or fails validation.
    """
    resolved = validate_trusted_file(config_path, expected_suffix=".json")
    try:
        raw = resolved.read_text(encoding="utf-8")
        config = TypeAdapter(HookConfig).validate_json(raw)
    except (OSError, ValidationError) as exc:
        msg = f"Invalid capture hook configuration {resolved}: {exc}"
        raise GateLoadError(msg) from exc

    base_dir = resolved.parent
    script = _resolve_relative(config.script, base_dir)
    gate_config = (
        _resolve_relative(config.gate_config_file, base_dir)
        if config.gate_config_file is not None
        else None
    )
    state_dir = (
        _resolve_relative(config.state_dir, base_dir)
        if config.state_dir is not None
        else None
    )
    token_file = config.token_file.expanduser()
    if not token_file.is_absolute():
        token_file = (base_dir / token_file).resolve()

    return HookConfig(
        script=script,
        enabled=config.enabled,
        symbol=config.symbol,
        gate_config_file=gate_config,
        upstream=config.upstream,
        token_file=token_file,
        state_dir=state_dir,
        include_preview=config.include_preview,
        include_settings=config.include_settings,
        write_preview_file=config.write_preview_file,
        scheduled_capture=config.scheduled_capture,
        poll_interval_seconds=config.poll_interval_seconds,
        cooldown_seconds=config.cooldown_seconds,
        max_preview_age_seconds=config.max_preview_age_seconds,
        preview_timeout_seconds=config.preview_timeout_seconds,
        capture_timeout_seconds=config.capture_timeout_seconds,
        on_error=config.on_error,
    )


def _resolve_relative(path: Path, base_dir: Path) -> Path:
    """Expand user paths and resolve relative paths against ``base_dir``."""
    expanded = path.expanduser()
    if expanded.is_absolute():
        return expanded
    return base_dir / expanded


def _instantiate_gate_class(
    gate_cls: type[object],
    gate_config_file: Path | None,
) -> object:
    """Instantiate a user gate class with an optional Pydantic dataclass."""
    init = gate_cls.__init__
    sig = inspect.signature(init)
    params = [
        param
        for name, param in sig.parameters.items()
        if name != "self"
        and param.kind
        not in {
            inspect.Parameter.VAR_POSITIONAL,
            inspect.Parameter.VAR_KEYWORD,
        }
    ]
    if not params:
        if gate_config_file is not None:
            msg = (
                f"{gate_cls.__name__}.__init__ takes no config parameter, "
                "but gate_config_file was provided"
            )
            raise GateLoadError(msg)
        return gate_cls()

    if len(params) > 1:
        msg = (
            f"{gate_cls.__name__}.__init__ may accept at most one Pydantic "
            "dataclass config parameter"
        )
        raise GateLoadError(msg)

    param = params[0]
    try:
        hints = get_type_hints(init)
    except Exception as exc:
        msg = (
            f"Could not resolve type annotations for "
            f"{gate_cls.__name__}.__init__: {exc}"
        )
        raise GateLoadError(msg) from exc

    config_type = hints.get(param.name)
    if config_type is None or not is_pydantic_dataclass(config_type):
        msg = (
            f"{gate_cls.__name__}.__init__ parameter '{param.name}' must be "
            "annotated with a pydantic.dataclasses.dataclass type"
        )
        raise GateLoadError(msg)

    if gate_config_file is None:
        if param.default is not inspect.Parameter.empty:
            return gate_cls()
        msg = (
            f"{gate_cls.__name__} requires gate_config_file for "
            f"'{param.name}: {config_type.__name__}'"
        )
        raise GateLoadError(msg)

    resolved_cfg = validate_trusted_file(
        gate_config_file, expected_suffix=".json"
    )
    try:
        raw_cfg = resolved_cfg.read_text(encoding="utf-8")
        typed_cfg = TypeAdapter(config_type).validate_json(raw_cfg)
    except (OSError, ValidationError) as exc:
        msg = (
            f"Invalid gate config {resolved_cfg} for "
            f"{config_type.__name__}: {exc}"
        )
        raise GateLoadError(msg) from exc
    factory = cast(Callable[[object], object], gate_cls)
    return factory(typed_cfg)


def load_gate(config: HookConfig) -> LoadedGate:
    """Import the configured Python hook and resolve its gate or function.

    Args:
        config: Validated hook configuration.

    Returns:
        A ``LoadedGate`` ready to evaluate ``CaptureContext`` instances.

    Raises:
        GateLoadError: If loading, symbol lookup, or instantiation fails.
    """
    script_path = validate_trusted_file(config.script, expected_suffix=".py")
    module_name = f"sony_pi_capture_hook_{script_path.stem}"
    spec = importlib.util.spec_from_file_location(module_name, script_path)
    if spec is None or spec.loader is None:
        msg = f"Cannot create module spec for hook script: {script_path}"
        raise GateLoadError(msg)

    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
    except Exception as exc:
        msg = f"Failed to import hook script {script_path}: {exc}"
        raise GateLoadError(msg) from exc

    target_name, target = _resolve_target(module, config.symbol, script_path)
    if isinstance(target, type):
        try:
            instance = _instantiate_gate_class(target, config.gate_config_file)
        except GateLoadError:
            raise
        except Exception as exc:
            msg = f"Failed to initialize {target_name}: {exc}"
            raise GateLoadError(msg) from exc
        method = getattr(instance, "should_capture", None)
        if not callable(method):
            msg = f"{target_name} must define a callable should_capture(ctx)"
            raise GateLoadError(msg)
        raw_close = getattr(instance, "close", None)
        closer: CloseCallback | None = (
            cast(CloseCallback, raw_close) if callable(raw_close) else None
        )
        return LoadedGate(
            name=target_name,
            evaluate=cast(GateCallback, method),
            closer=closer,
        )

    if config.gate_config_file is not None:
        msg = (
            "gate_config_file is only supported when loading a CaptureGate "
            "class, not a standalone function"
        )
        raise GateLoadError(msg)
    return LoadedGate(
        name=target_name,
        evaluate=cast(GateCallback, target),
        closer=None,
    )


def _resolve_target(
    module: object,
    symbol: str | None,
    script_path: Path,
) -> tuple[str, object]:
    """Select the configured symbol, ``CaptureGate`` class, or function."""
    if symbol is not None:
        if not hasattr(module, symbol):
            msg = f"Symbol '{symbol}' not found in {script_path}"
            raise GateLoadError(msg)
        target: object = getattr(module, symbol)
        if not callable(target):
            msg = f"Symbol '{symbol}' in {script_path} is not callable"
            raise GateLoadError(msg)
        return symbol, target

    gate_cls: object | None = getattr(module, "CaptureGate", None)
    fn: object | None = getattr(module, "should_capture", None)
    has_cls = isinstance(gate_cls, type)
    has_fn = callable(fn) and not isinstance(fn, type)

    if has_cls and has_fn:
        msg = (
            f"{script_path} defines both CaptureGate and should_capture; "
            "set 'symbol' explicitly in config"
        )
        raise GateLoadError(msg)
    if has_cls and gate_cls is not None:
        return "CaptureGate", gate_cls
    if has_fn and fn is not None:
        return "should_capture", fn

    msg = (
        f"{script_path} must define a CaptureGate class or a "
        "should_capture(ctx) function"
    )
    raise GateLoadError(msg)


def sanitize_reason(reason: str | None) -> str | None:
    """Strip control characters and normalize whitespace in a log reason."""
    if reason is None:
        return None
    cleaned = _CONTROL_CHARS.sub(" ", reason).strip()
    if not cleaned:
        return None
    return cleaned[:MAX_REASON_LENGTH]


def normalize_decision(raw: object) -> CaptureDecision:
    """Strictly convert a hook return value to a ``CaptureDecision``.

    Args:
        raw: Return value produced by ``should_capture(ctx)``.

    Returns:
        Validated ``CaptureDecision`` with a sanitized reason.

    Raises:
        GateContractError: If ``raw`` is neither a native ``bool`` nor a
            ``CaptureDecision`` instance.
    """
    if type(raw) is bool:
        return CaptureDecision(capture=raw)
    if isinstance(raw, CaptureDecision):
        return CaptureDecision(
            capture=raw.capture,
            reason=sanitize_reason(raw.reason),
        )
    if type(raw).__name__ == "bool_":
        msg = (
            "Hook returned numpy.bool_; cast to native Python bool with "
            "bool(...) or return CaptureDecision(capture=bool(...))"
        )
        raise GateContractError(msg)
    msg = f"Hook must return bool or CaptureDecision, got {type(raw).__name__}"
    raise GateContractError(msg)
