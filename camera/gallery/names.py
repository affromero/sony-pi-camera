"""Keep the framing of a magnified photo in its file name.

The camera reports its focus magnifier as a ratio in tenths and a center on a
640 x 428 grid. A photo named ``<name>-framed-59-320-214.jpg`` was taken at
5.9x around the point (320, 214). The file itself holds the full frame until a
companion host crops it.
"""

from __future__ import annotations

import re
from typing import TypedDict

GRID_WIDTH = 640
GRID_HEIGHT = 428
FRAMED_RE = re.compile(
    r"\d{8}-\d{6}-[0-9a-f]{8}"
    r"(?:-(?:scheduled|sunrise|sunset|sun|fixed))?"
    r"-framed-(?P<ratio>\d{2,4})-(?P<x>\d{1,3})-(?P<y>\d{1,3})\.jpg"
)


class Viewport(TypedDict):
    """Magnification and center, the center as a share of the full frame."""

    ratio: float
    x: float
    y: float


def viewport_from_raw(ratio: int, point: int) -> Viewport:
    """Convert the two numbers the camera reports for its magnifier."""
    return {
        "ratio": max(1, ratio / 10),
        "x": (point >> 16) / GRID_WIDTH,
        "y": (point & 65535) / GRID_HEIGHT,
    }


def framing_suffix(state: Viewport) -> str:
    """Return the part of a file name that records this framing."""
    ratio = round(state["ratio"] * 10)
    x = round(state["x"] * GRID_WIDTH)
    y = round(state["y"] * GRID_HEIGHT)
    return f"-framed-{ratio}-{x}-{y}"


def framing_of(name: str) -> Viewport | None:
    """Return the framing a photo still needs, or None to show it as it is."""
    match = FRAMED_RE.fullmatch(name)
    if match is None:
        return None
    point = (int(match["x"]) << 16) | int(match["y"])
    return viewport_from_raw(int(match["ratio"]), point)
