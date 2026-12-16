"""Sony α7 III setting definitions and response normalization."""

from fractions import Fraction
from typing import NotRequired, TypedDict

SETTINGS = (
    "iso",
    "shutterspeed",
    "f-number",
    "exposurecompensation",
    "exposuremetermode",
    "whitebalance",
    "colortemperature",
    "liveviewsettingeffect",
    "focusmode",
    "focusarea",
    "capturemode",
    "imagequality",
    "imagesize",
    "aspectratio",
    "sensorcrop",
)
COLOR_TEMPERATURES = tuple(str(k) for k in range(2500, 10000, 100))
CAPTURE_MODES = (
    "Single Shot",
    "Selftimer 2s",
    "Selftimer 5s",
    "Selftimer 10s",
)


class SettingData(TypedDict):
    choices: list[str]
    current: NotRequired[str]
    readonly: NotRequired[bool]


def shutter_available(value: str, mode: str | None) -> bool:
    if value.lower() == "bulb":
        return mode == "M"
    try:
        return Fraction(1, 8000) <= Fraction(value) <= 30
    except (ValueError, ZeroDivisionError):
        return False


def parse_setting(
    name: str, output: str, mode: str | None = None
) -> SettingData:
    choices: list[str] = []
    result: SettingData = {"choices": choices}
    for line in output.splitlines():
        if line.startswith("Current: "):
            result["current"] = line[9:]
        elif line.startswith("Readonly: "):
            result["readonly"] = line[10:] != "0"
        elif line.startswith("Choice: "):
            _, value = line[8:].split(" ", 1)
            choices.append(value)
    if name == "iso":
        result["choices"] = [
            v
            for v in choices
            if v == "Auto ISO" or (v.isdecimal() and 50 <= int(v) <= 204800)
        ]
    elif name == "shutterspeed":
        result["choices"] = [v for v in choices if shutter_available(v, mode)]
        if mode not in {"M", "S"}:
            result["readonly"] = True
    elif name == "exposurecompensation":
        # The physical exposure compensation dial overrides USB writes.
        result["choices"] = [v for v in choices if not v.endswith(".5")]
        result["readonly"] = True
    elif name == "colortemperature":
        result["choices"] = list(COLOR_TEMPERATURES)
        if result.get("current") not in COLOR_TEMPERATURES:
            result["readonly"] = True
    elif name == "focusmode":
        result["choices"] = [
            v for v in choices if not v.startswith("Unknown value ")
        ]
    elif name == "capturemode":
        result["choices"] = [v for v in choices if v in CAPTURE_MODES]
    elif name == "sensorcrop":
        # This body reports its crop state but ignores USB writes to it.
        result["readonly"] = True
    elif name == "f-number":
        # The installed Sigma 35mm F1.2 DG DN Art supports f/1.2 to f/16.
        # gPhoto instead reports a generic f/1 to f/64 range.
        result["choices"] = [
            value
            for value in choices
            if value.startswith("f/") and 1.2 <= float(value[2:]) <= 16
        ]
    return result
