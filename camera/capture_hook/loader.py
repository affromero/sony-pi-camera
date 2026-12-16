"""Trusted module loader and strict decision validator for capture hooks."""

import hashlib
import importlib.abc
import importlib.util
import inspect
import os
import re
import stat
import sys
import uuid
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
MAX_CONFIG_BYTES = 64 * 1024
MAX_SCRIPT_BYTES = 1024 * 1024
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]+")
_NON_OWNER_WRITE_BITS = stat.S_IWGRP | stat.S_IWOTH
_GROUP_AND_OTHER_BITS = stat.S_IRWXG | stat.S_IRWXO
_PRIVATE_DIR_MODE = 0o700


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
    module_name: str | None = None

    def should_capture(self, ctx: CaptureContext) -> CaptureDecision:
        """Invoke the gate and validate its returned capture decision."""
        return normalize_decision(self.evaluate(ctx))

    def close(self) -> None:
        """Close the gate instance and evict its isolated module entry."""
        try:
            if self.closer is not None:
                self.closer()
        finally:
            if self.module_name is not None:
                sys.modules.pop(self.module_name, None)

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


class _VerifiedSourceLoader(importlib.abc.SourceLoader):
    """In-memory ``SourceLoader`` that compiles pre-verified bytes only."""

    def __init__(self, filename: str, source_bytes: bytes) -> None:
        self._filename = filename
        self._source_bytes = source_bytes

    def get_filename(self, fullname: str) -> str:
        """Return the canonical source path for tracebacks and inspect."""
        _ = fullname
        return self._filename

    def get_data(self, path: str) -> bytes:
        """Serve only the already-verified source bytes without bytecode."""
        if path != self._filename:
            msg = f"Unexpected loader read for {path}"
            raise OSError(msg)
        return self._source_bytes


def _validate_ancestor_chain(directory: Path, euid: int) -> None:
    """Verify every ancestor up to ``/`` cannot be tampered with by others."""
    current = directory
    while True:
        parent = current.parent
        if parent == current:
            break
        anc_stat = parent.stat()
        if anc_stat.st_uid not in {euid, 0}:
            msg = f"Untrusted ancestor directory owner: {parent}"
            raise GateLoadError(msg)
        if anc_stat.st_mode & _NON_OWNER_WRITE_BITS:
            is_sticky_root = anc_stat.st_uid == 0 and bool(
                anc_stat.st_mode & stat.S_ISVTX
            )
            if not is_sticky_root:
                msg = f"Writable ancestor directory is unsafe: {parent}"
                raise GateLoadError(msg)
        current = parent


def validate_trusted_directory(path: Path) -> Path:
    """Verify an existing directory is user-owned, private, and safe.

    Args:
        path: Directory path to verify.

    Returns:
        Resolved canonical path to the verified directory.

    Raises:
        GateLoadError: If the path is a symlink, not a directory, owned by
            another user, writable by others, or under an unsafe ancestor.
    """
    expanded = path.expanduser()
    try:
        link_stat = expanded.lstat()
    except OSError as exc:
        msg = f"Directory does not exist: {path}"
        raise GateLoadError(msg) from exc

    if stat.S_ISLNK(link_stat.st_mode):
        msg = f"Directory must not be a symlink: {expanded}"
        raise GateLoadError(msg)
    if not stat.S_ISDIR(link_stat.st_mode):
        msg = f"Expected a directory: {expanded}"
        raise GateLoadError(msg)

    resolved = expanded.resolve(strict=True)
    euid = os.geteuid()
    dir_stat = resolved.stat()
    if dir_stat.st_uid != euid:
        msg = f"Directory must be owned by current user: {resolved}"
        raise GateLoadError(msg)
    if dir_stat.st_mode & _NON_OWNER_WRITE_BITS:
        msg = f"Directory must not be group- or world-writable: {resolved}"
        raise GateLoadError(msg)
    _validate_ancestor_chain(resolved, euid)
    return resolved


def ensure_trusted_directory(path: Path) -> Path:
    """Create ``path`` with ``0700`` if absent, or validate it if present."""
    expanded = path.expanduser()
    if not expanded.exists() and not expanded.is_symlink():
        parent_resolved = expanded.parent.resolve(strict=True)
        euid = os.geteuid()
        parent_stat = parent_resolved.stat()
        if parent_stat.st_uid != euid:
            msg = (
                "Cannot create state_dir under directory not owned by "
                f"current user: {parent_resolved}"
            )
            raise GateLoadError(msg)
        if parent_stat.st_mode & _NON_OWNER_WRITE_BITS:
            msg = (
                "Cannot create state_dir under writable directory: "
                f"{parent_resolved}"
            )
            raise GateLoadError(msg)
        _validate_ancestor_chain(parent_resolved, euid)
        expanded.mkdir(mode=_PRIVATE_DIR_MODE)
        expanded.chmod(_PRIVATE_DIR_MODE)
    return validate_trusted_directory(expanded)


def read_trusted_file_bytes(
    path: Path,
    *,
    expected_suffix: str | None,
    max_bytes: int,
    require_owner_only: bool = False,
) -> tuple[Path, bytes]:
    """Open a trusted local file with ``O_NOFOLLOW``, verify, and read once.

    Args:
        path: Candidate file path.
        expected_suffix: Required lowercase filename suffix, or ``None``.
        max_bytes: Maximum allowed file size in bytes.
        require_owner_only: If ``True``, reject any group/other permissions.

    Returns:
        Tuple of ``(canonical_path, content_bytes)``.

    Raises:
        GateLoadError: If the file or its directory chain fails validation,
            is a symlink or special file, or exceeds ``max_bytes``.
    """
    expanded = path.expanduser()
    if (
        expected_suffix is not None
        and expanded.suffix.lower() != expected_suffix
    ):
        msg = f"Hook file must end with {expected_suffix}: {expanded}"
        raise GateLoadError(msg)

    parent_dir = validate_trusted_directory(expanded.parent)
    canonical = parent_dir / expanded.name
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(canonical, flags)
    except OSError as exc:
        msg = f"Unable to open trusted file (symlinks disallowed): {canonical}"
        raise GateLoadError(msg) from exc

    try:
        file_stat = os.fstat(fd)
        euid = os.geteuid()
        if not stat.S_ISREG(file_stat.st_mode):
            msg = f"Hook path must be a regular file: {canonical}"
            raise GateLoadError(msg)
        if file_stat.st_uid != euid:
            msg = f"Hook file must be owned by current user: {canonical}"
            raise GateLoadError(msg)
        forbidden = (
            _GROUP_AND_OTHER_BITS
            if require_owner_only
            else _NON_OWNER_WRITE_BITS
        )
        if file_stat.st_mode & forbidden:
            detail = (
                "owner-only (0600)"
                if require_owner_only
                else "not group- or world-writable"
            )
            msg = f"Hook file permissions must be {detail}: {canonical}"
            raise GateLoadError(msg)
        if file_stat.st_size > max_bytes:
            msg = f"Hook file exceeds {max_bytes} byte limit: {canonical}"
            raise GateLoadError(msg)
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            data = handle.read(max_bytes + 1)
    finally:
        if fd >= 0:
            os.close(fd)

    if len(data) > max_bytes:
        msg = f"Hook file exceeds {max_bytes} byte limit: {canonical}"
        raise GateLoadError(msg)
    return canonical, data


def read_bounded_regular_file(path: Path, *, max_bytes: int) -> bytes:
    """Read a regular non-symlink local file up to ``max_bytes``."""
    expanded = path.expanduser()
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(expanded, flags)
    except OSError as exc:
        msg = f"Unable to open regular file: {path}"
        raise GateLoadError(msg) from exc
    try:
        file_stat = os.fstat(fd)
        if not stat.S_ISREG(file_stat.st_mode):
            msg = f"Path must be a regular file: {path}"
            raise GateLoadError(msg)
        if file_stat.st_size > max_bytes:
            msg = f"File exceeds {max_bytes} byte limit: {path}"
            raise GateLoadError(msg)
        with os.fdopen(fd, "rb") as handle:
            fd = -1
            data = handle.read(max_bytes + 1)
    finally:
        if fd >= 0:
            os.close(fd)
    if len(data) > max_bytes:
        msg = f"File exceeds {max_bytes} byte limit: {path}"
        raise GateLoadError(msg)
    return data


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
    resolved, raw_bytes = read_trusted_file_bytes(
        config_path,
        expected_suffix=".json",
        max_bytes=MAX_CONFIG_BYTES,
    )
    try:
        raw = raw_bytes.decode("utf-8")
        config = TypeAdapter(HookConfig).validate_json(raw)
    except (UnicodeDecodeError, ValidationError) as exc:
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
    token_file = _resolve_relative(config.token_file, base_dir)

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
    sig = inspect.signature(gate_cls)
    params = [
        param
        for param in sig.parameters.values()
        if param.kind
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
        hints = get_type_hints(gate_cls.__init__)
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

    resolved_cfg, raw_bytes = read_trusted_file_bytes(
        gate_config_file,
        expected_suffix=".json",
        max_bytes=MAX_CONFIG_BYTES,
    )
    try:
        typed_cfg = TypeAdapter(config_type).validate_json(
            raw_bytes.decode("utf-8")
        )
    except (UnicodeDecodeError, ValidationError) as exc:
        msg = (
            f"Invalid gate config {resolved_cfg} for "
            f"{config_type.__name__}: {exc}"
        )
        raise GateLoadError(msg) from exc

    if param.kind is inspect.Parameter.KEYWORD_ONLY:
        kw_factory = cast(Callable[..., object], gate_cls)
        return kw_factory(**{param.name: typed_cfg})
    pos_factory = cast(Callable[[object], object], gate_cls)
    return pos_factory(typed_cfg)


def load_gate(config: HookConfig) -> LoadedGate:
    """Import the configured Python hook and resolve its gate or function.

    Args:
        config: Validated hook configuration.

    Returns:
        A ``LoadedGate`` ready to evaluate ``CaptureContext`` instances.

    Raises:
        GateLoadError: If loading, symbol lookup, or instantiation fails.
    """
    script_path, source_bytes = read_trusted_file_bytes(
        config.script,
        expected_suffix=".py",
        max_bytes=MAX_SCRIPT_BYTES,
    )
    digest = hashlib.sha256(str(script_path).encode("utf-8")).hexdigest()[:16]
    module_name = f"sony_pi_capture_hook_{digest}_{uuid.uuid4().hex[:8]}"
    loader = _VerifiedSourceLoader(str(script_path), source_bytes)
    spec = importlib.util.spec_from_loader(
        module_name,
        loader,
        origin=str(script_path),
    )
    if spec is None:
        msg = f"Cannot create module spec for hook script: {script_path}"
        raise GateLoadError(msg)

    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    try:
        loader.exec_module(module)
        return _build_loaded_gate(module, config, script_path, module_name)
    except GateLoadError:
        sys.modules.pop(module_name, None)
        raise
    except Exception as exc:
        sys.modules.pop(module_name, None)
        msg = f"Failed to load hook script {script_path}: {exc}"
        raise GateLoadError(msg) from exc


def _build_loaded_gate(
    module: object,
    config: HookConfig,
    script_path: Path,
    module_name: str,
) -> LoadedGate:
    """Resolve and instantiate the target gate class or function."""
    target_name, target = _resolve_target(module, config.symbol, script_path)
    if isinstance(target, type):
        instance = _instantiate_gate_class(target, config.gate_config_file)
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
            module_name=module_name,
        )

    if config.gate_config_file is not None:
        msg = (
            "gate_config_file is only supported when loading a "
            "CaptureGate class, not a standalone function"
        )
        raise GateLoadError(msg)
    return LoadedGate(
        name=target_name,
        evaluate=cast(GateCallback, target),
        closer=None,
        module_name=module_name,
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
