"""Command-line entrypoint for the companion-host capture hook worker."""

import argparse
import logging
import signal
import sys
import threading
from collections.abc import Sequence
from contextlib import redirect_stdout
from pathlib import Path
from types import FrameType

from pydantic import TypeAdapter

from camera.capture_hook.loader import CaptureHookError, load_hook_config
from camera.capture_hook.models import CaptureDecision, CaptureResult
from camera.capture_hook.runner import HookRunner

_RESULT_ADAPTER = TypeAdapter(CaptureResult)
_EXIT_OK = 0
_EXIT_ERROR = 1


def build_parser() -> argparse.ArgumentParser:
    """Build the CLI parser for ``watch``, ``once``, and ``test``."""
    parser = argparse.ArgumentParser(
        prog="python -m camera.capture_hook",
        description=(
            "Run a strongly typed Python capture gate on a companion host "
            "over the Pi's SSH loopback tunnel."
        ),
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Enable debug logging.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    watch_parser = subparsers.add_parser(
        "watch",
        help="Keep the gate warm in memory and poll previews continuously.",
    )
    watch_parser.add_argument(
        "--config",
        type=Path,
        required=True,
        help="Path to capture-hook.json.",
    )

    once_parser = subparsers.add_parser(
        "once",
        help="Evaluate one live preview and capture if approved.",
    )
    once_parser.add_argument(
        "--config",
        type=Path,
        required=True,
        help="Path to capture-hook.json.",
    )

    test_parser = subparsers.add_parser(
        "test",
        help="Dry-run the gate without calling the camera capture endpoint.",
    )
    test_parser.add_argument(
        "--config",
        type=Path,
        required=True,
        help="Path to capture-hook.json.",
    )
    source_group = test_parser.add_mutually_exclusive_group(required=True)
    source_group.add_argument(
        "--image",
        type=Path,
        help="Local JPEG image to evaluate without touching the Pi.",
    )
    source_group.add_argument(
        "--live",
        action="store_true",
        help="Fetch one live preview from the Pi without firing the shutter.",
    )
    return parser


def _write_result(result: CaptureResult) -> None:
    """Serialize a ``CaptureResult`` as one JSON line to stdout."""
    payload = _RESULT_ADAPTER.dump_json(result).decode("utf-8")
    sys.stdout.write(payload + "\n")
    sys.stdout.flush()


def _install_signal_handlers(stop_event: threading.Event) -> None:
    """Translate ``SIGINT`` and ``SIGTERM`` into a clean watch-loop stop."""

    def _handle(_signum: int, _frame: FrameType | None) -> None:
        stop_event.set()

    signal.signal(signal.SIGINT, _handle)
    signal.signal(signal.SIGTERM, _handle)


def main(argv: Sequence[str] | None = None) -> int:
    """Execute the capture hook CLI and return a process exit code."""
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    try:
        config = load_hook_config(args.config)
        if args.command == "test" and args.live and not config.include_preview:
            sys.stderr.write(
                "Error: --live requires include_preview=true in "
                "capture-hook.json\n"
            )
            return _EXIT_ERROR

        if args.command in {"once", "watch"} and not config.enabled:
            if args.command == "once":
                _write_result(
                    CaptureResult(
                        captured=False,
                        decision=CaptureDecision(
                            capture=False,
                            reason="hook disabled",
                        ),
                    )
                )
            return _EXIT_OK

        if args.command == "watch":
            stop_event = threading.Event()
            _install_signal_handlers(stop_event)
            with HookRunner(config) as runner:
                runner.watch(stop_event=stop_event)
            return _EXIT_OK

        with (
            redirect_stdout(sys.stderr),
            HookRunner(config) as runner,
        ):
            if args.command == "once":
                result = runner.evaluate_once()
            else:
                result = runner.evaluate_once(
                    dry_run=True,
                    image_path=args.image if not args.live else None,
                )
        _write_result(result)
    except CaptureHookError as exc:
        sys.stderr.write(f"Error: {exc}\n")
        return _EXIT_ERROR
    else:
        return _EXIT_OK
