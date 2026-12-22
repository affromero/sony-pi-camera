"""Manage one user's daily capture timer through a private systemd socket."""

import json
import math
import os
import pwd
import re
import socket
import subprocess
import sys
import tempfile
from datetime import UTC, date, datetime, timedelta
from hashlib import sha256
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from astral import Observer, SunDirection
from astral.sun import (
    azimuth,
    elevation,
    noon,
    sunrise,
    sunset,
    time_at_elevation,
)

TIME = r"(?:[01][0-9]|2[0-3]):[0-5][0-9]"
MANAGED = "zz-sony-dashboard.conf"
HEADER = "# Managed by Sony Pi Camera\n"
EMPTY = "# Camera schedule cleared. Time zone: "
SOLAR = "# Sony Pi Camera solar rules: "
UNIT_DIR = Path("/etc/systemd/system")
IDLE_SECONDS = 60


def timezone(value: object) -> str:
    if not isinstance(value, str) or not re.fullmatch(
        r"[A-Za-z][A-Za-z0-9_+/-]{0,99}", value
    ):
        raise ValueError("Choose an IANA timezone such as America/Chicago.")
    try:
        ZoneInfo(value)
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise ValueError("Unknown timezone.") from exc
    return value


def validate_solar_rule(rule: object) -> tuple[dict, tuple]:
    if not isinstance(rule, dict):
        raise ValueError("Choose a valid solar capture rule.")
    event = rule.get("event")
    if event in ("sunrise", "sunset"):
        if (
            set(rule) != {"event", "offset"}
            or type(rule["offset"]) is not int
            or not -720 <= rule["offset"] <= 720
        ):
            raise ValueError("Choose a solar offset of up to 720 minutes.")
        normalized = {"event": event, "offset": rule["offset"]}
        return normalized, (event, rule["offset"])
    if event == "sun":
        angle = rule.get("elevation")
        direction = rule.get("direction")
        if (
            set(rule) != {"event", "elevation", "direction"}
            or direction not in ("rising", "setting")
            or isinstance(angle, bool)
            or not isinstance(angle, (int, float))
            or not math.isfinite(angle)
            or not -18 <= angle <= 89
        ):
            raise ValueError(
                "Choose a sun elevation between -18 and 89 degrees."
            )
        deg = round(float(angle), 1)
        if deg == 0:
            deg = 0.0
        normalized = {
            "event": "sun",
            "elevation": deg,
            "direction": direction,
        }
        return normalized, ("sun", deg, direction)
    raise ValueError("Choose a sunrise, sunset, or sun elevation rule.")


def validate(data: object) -> dict:
    required = {"enabled", "times", "timezone"}
    if (
        not isinstance(data, dict)
        or not required <= set(data)
        or (set(data) - required - {"solar", "location", "facing"})
    ):
        raise ValueError("Expected enabled, times, and timezone.")
    times = data["times"]
    rules = data.get("solar", [])
    if type(data["enabled"]) is not bool:
        raise ValueError("Enabled must be true or false.")
    if (
        not isinstance(times, list)
        or not isinstance(rules, list)
        or len(times) + len(rules) > 24
        or (data["enabled"] and not (times or rules))
        or not all(isinstance(t, str) and re.fullmatch(TIME, t) for t in times)
        or len(set(times)) != len(times)
    ):
        raise ValueError(
            "Choose up to 24 distinct times, with at least one when enabled."
        )
    config: dict = dict(
        enabled=data["enabled"],
        times=sorted(times),
        timezone=timezone(data["timezone"]),
    )
    location = data.get("location")
    if location is not None:
        if (
            not isinstance(location, dict)
            or set(location) != {"latitude", "longitude"}
            or not all(
                type(location[key]) in {float, int}
                and -limit <= location[key] <= limit
                for key, limit in (("latitude", 90), ("longitude", 180))
            )
        ):
            raise ValueError("Enter valid camera latitude and longitude.")
        config["location"] = location
    facing = data.get("facing")
    if facing is not None:
        if (
            isinstance(facing, bool)
            or not isinstance(facing, (int, float))
            or not math.isfinite(facing)
            or not 0 <= facing <= 360
        ):
            raise ValueError(
                "Enter a camera facing bearing from 0 to 360 degrees."
            )
        bearing = round(float(facing), 1) % 360.0
        if bearing == 0:
            bearing = 0.0
        config["facing"] = bearing
    if rules:
        if location is None:
            raise ValueError("Set the camera location for solar triggers.")
        normalized_rules = []
        seen = set()
        for rule in rules:
            normalized, key = validate_solar_rule(rule)
            if key in seen:
                raise ValueError("Choose distinct solar capture rules.")
            seen.add(key)
            normalized_rules.append(normalized)
        config["solar"] = normalized_rules
    return config


def solar_occurrences(settings: dict, now: datetime) -> list[list[datetime]]:
    rules = settings.get("solar", [])
    if not rules:
        return []
    observer = Observer(**settings["location"])
    zone = ZoneInfo(settings["timezone"])
    today = now.astimezone(zone).date()
    result = []
    for rule in rules:
        dates = []
        for delta in range(-1, 9):
            day = today + timedelta(days=delta)
            try:
                if rule["event"] == "sun":
                    direction = (
                        SunDirection.RISING
                        if rule["direction"] == "rising"
                        else SunDirection.SETTING
                    )
                    at = time_at_elevation(
                        observer, rule["elevation"], day, direction, zone
                    )
                    at = at.astimezone(UTC).replace(microsecond=0)
                else:
                    event = sunrise if rule["event"] == "sunrise" else sunset
                    at = event(observer, day, zone)
                    at = at.astimezone(UTC).replace(microsecond=0) + timedelta(
                        minutes=rule["offset"]
                    )
            except ValueError:
                continue
            if at > now:
                dates.append(at)
        result.append(dates)
    return result


def solar_positions(
    settings: dict, occurrences: list[list[datetime]]
) -> list[dict[str, float] | None]:
    if not occurrences or not settings.get("location"):
        return []
    observer = Observer(**settings["location"])
    positions: list[dict[str, float] | None] = []
    for dates in occurrences:
        if not dates:
            positions.append(None)
            continue
        at = dates[0]
        el = round(elevation(observer, at), 1)
        az = round(azimuth(observer, at), 1) % 360.0
        positions.append(
            {
                "elevation": 0.0 if el == 0 else el,
                "azimuth": 0.0 if az == 0 else az,
            }
        )
    return positions


def capture_rule(settings: dict, triggered_at: datetime) -> str:
    if not settings["enabled"]:
        return "scheduled"
    earliest = triggered_at - timedelta(seconds=5)
    local = triggered_at.astimezone(ZoneInfo(settings["timezone"]))
    kinds = set()
    if local.second < 5 and local.strftime("%H:%M") in settings["times"]:
        kinds.add("fixed")
    for rule, occurrences in zip(
        settings.get("solar", []),
        solar_occurrences(settings, earliest),
        strict=True,
    ):
        if any(at <= triggered_at for at in occurrences):
            kinds.add(rule["event"])
    return kinds.pop() if len(kinds) == 1 else "scheduled"


def calendar_hash(entries: list[str]) -> str:
    return sha256("\n".join(entries).encode()).hexdigest()


def saved_rules(unit_text: str, *, armed: bool) -> dict | None:
    for line in unit_text.splitlines():
        if line.startswith(SOLAR):
            data = json.loads(line.removeprefix(SOLAR))
            entries, cleared_zone = timer_calendar(unit_text)
            expected = data["calendarHash"]
            if data["armed"] != armed or (
                calendar_hash(entries) != expected
                if expected
                else not cleared_zone
            ):
                raise RuntimeError(
                    "The capture timer changed outside the camera dashboard."
                )
            return validate(data["settings"])
    return None


def ctl(*args: str) -> str:
    result = subprocess.run(
        ["/usr/bin/systemctl", *args],
        capture_output=True,
        text=True,
        timeout=20,
        env={**os.environ, "LC_ALL": "C", "TZ": "UTC"},
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "Systemd command failed.")
    return result.stdout.strip()


def pi_timezone() -> str:
    result = subprocess.run(
        ["/usr/bin/timedatectl", "show", "-p", "Timezone", "--value"],
        capture_output=True,
        text=True,
        timeout=5,
        check=True,
    )
    return timezone(result.stdout.strip())


def timer_calendar(unit_text: str) -> tuple[list[str], str | None]:
    section = ""
    calendar: list[str] = []
    cleared_zone = None
    for line in unit_text.splitlines():
        line = line.strip()
        if line.startswith("["):
            section = line
        if section == "[Timer]" and line.startswith(EMPTY):
            cleared_zone = timezone(line.removeprefix(EMPTY))
        if section != "[Timer]" or line.startswith(("#", ";")):
            continue
        key, equals, value = line.partition("=")
        if not equals:
            continue
        key = key.strip()
        if key == "OnCalendar":
            if value.strip():
                calendar.append(value.strip())
            else:
                calendar.clear()
        elif key not in {"AccuracySec", "Persistent"}:
            raise RuntimeError(f"Timer uses administrator setting {key}.")
    return calendar, cleared_zone


def daily_times(unit_text: str) -> tuple[list[str], str, bool]:
    calendar, cleared_zone = timer_calendar(unit_text)
    times = []
    zones = set()
    inherits_timezone = True
    for entry in calendar:
        match = re.fullmatch(rf"\*-\*-\* ({TIME})(?::00)?(?: (\S+))?", entry)
        if not match:
            raise RuntimeError("Timer uses a custom calendar expression.")
        times.append(match[1])
        zones.add(match[2] or pi_timezone())
        inherits_timezone = inherits_timezone and match[2] is None
    if len(zones) != 1:
        raise RuntimeError("Timer needs daily times in one timezone.")
    if cleared_zone:
        return [], cleared_zone, False
    return times, zones.pop(), inherits_timezone


def state(unit: str) -> dict:
    properties = dict(
        line.split("=", 1)
        for line in ctl(
            "show", "-p", "ActiveState,UnitFileState,NeedDaemonReload", unit
        ).splitlines()
    )
    enabled = properties["UnitFileState"]
    if properties["NeedDaemonReload"] != "no" or (
        enabled,
        properties["ActiveState"],
    ) not in {("enabled", "active"), ("disabled", "inactive")}:
        raise RuntimeError("Timer state requires administrator attention.")
    body = ctl("cat", unit)
    rules = saved_rules(body, armed=enabled == "enabled")
    if rules is not None:
        if not rules["enabled"] and enabled == "enabled":
            raise RuntimeError("The disabled schedule has an active timer.")
        return rules
    times, zone, _ = daily_times(body)
    return validate(
        dict(enabled=enabled == "enabled", times=times, timezone=zone)
    )


def replace(path: Path, content: str) -> None:
    with tempfile.NamedTemporaryFile(
        dir=path.parent, delete=False, mode="w"
    ) as file:
        temp = Path(file.name)
        try:
            file.write(content)
            file.flush()
            os.fchmod(file.fileno(), 0o600 if SOLAR in content else 0o644)
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)


def tomorrow_sun(settings: dict, now: datetime) -> dict | None:
    if not settings.get("location"):
        return None
    zone = ZoneInfo(settings["timezone"])
    day = now.astimezone(zone).date() + timedelta(days=1)
    observer = Observer(**settings["location"])
    result: dict[str, str | int | float | None] = {"date": day.isoformat()}
    for event in (sunrise, sunset):
        name = event.__name__
        try:
            at = event(observer, day, zone)
            result[name] = int(at.timestamp())
            result[f"{name}Azimuth"] = round(azimuth(observer, at), 1)
        except ValueError:
            result[name] = None
            result[f"{name}Azimuth"] = None
    solar_noon = noon(observer, day, zone)
    result["noon"] = int(solar_noon.timestamp())
    result["noonElevation"] = round(elevation(observer, solar_noon), 1)
    jun = elevation(observer, noon(observer, date(day.year, 6, 21), zone))
    dec = elevation(observer, noon(observer, date(day.year, 12, 21), zone))
    lat = abs(settings["location"]["latitude"])
    result["yearMaxElevation"] = (
        90.0 if lat <= 23.44 else round(max(jun, dec), 1)
    )
    result["yearMinElevation"] = round(min(jun, dec), 1)
    return result


def parse_timestamp(stamp: str) -> datetime | None:
    parts = stamp.split()
    if not stamp or stamp in {"n/a", "infinity"} or len(parts) < 3:
        return None
    return datetime.fromisoformat(f"{parts[1]} {parts[2]}").replace(tzinfo=UTC)


def timer_timestamp(unit: str, prop: str) -> datetime | None:
    return parse_timestamp(ctl("show", "-p", prop, "--value", unit))


def trigger_time(unit: str, reported: datetime, now: datetime) -> datetime:
    last_trigger = timer_timestamp(unit, "LastTriggerUSec")
    if last_trigger is None:
        return reported
    if abs(reported - last_trigger) <= timedelta(seconds=30):
        return last_trigger
    if reported < last_trigger <= now + timedelta(
        seconds=5
    ) and now - last_trigger <= timedelta(minutes=6):
        return last_trigger
    return reported


def schedule_response(unit: str, settings: dict) -> dict:
    next_capture_at = None
    inherits_timezone = False
    if settings["enabled"]:
        next_at = timer_timestamp(unit, "NextElapseUSecRealtime")
        if next_at is not None:
            next_capture_at = int(next_at.timestamp())
    elif (
        not settings.get("solar")
        and not settings.get("location")
        and settings.get("facing") is None
    ):
        _, _, inherits_timezone = daily_times(ctl("cat", unit))
    now = datetime.now(UTC)
    occurrences = solar_occurrences(settings, now)
    return {
        **settings,
        "nextCaptureAt": next_capture_at,
        "inheritsTimezone": inherits_timezone,
        "tomorrowSun": tomorrow_sun(settings, now),
        "solarNext": [
            int(dates[0].timestamp()) if dates else None
            for dates in occurrences
        ],
        "solarPosition": solar_positions(settings, occurrences),
    }


def update(unit: str, data: object, *, refresh: bool = False) -> dict:
    requested = validate(data)
    previous = state(unit)
    if previous == requested and not refresh:
        return previous
    path = UNIT_DIR / (unit + ".d") / MANAGED
    old = path.read_text() if path.exists() else None
    if old is not None and not old.startswith(HEADER):
        raise RuntimeError("Schedule drop-in belongs to the administrator.")
    content = (
        HEADER
        + "[Timer]\nOnCalendar=\n"
        + "".join(
            f"OnCalendar=*-*-* {t}:00 {requested['timezone']}\n"
            for t in requested["times"]
        )
    )
    dates = sorted(
        {
            at
            for rule in solar_occurrences(requested, datetime.now(UTC))
            for at in rule
        }
    )
    if not requested["times"] and not dates:
        # systemd requires at least one trigger in a valid timer unit.
        # Keep the stock trigger inert and record the cleared schedule.
        content = (
            HEADER
            + "[Unit]\nConditionPathExists=!/\n"
            + "[Timer]\n"
            + EMPTY
            + requested["timezone"]
            + "\n"
        )
    if dates:
        content += "".join(
            f"OnCalendar={at:%Y-%m-%d %H:%M:%S} UTC\n" for at in dates
        )
    armed = requested["enabled"] and bool(requested["times"] or dates)
    if (
        requested.get("solar")
        or requested.get("location")
        or requested.get("facing") is not None
    ):
        entries, cleared_zone = timer_calendar(content)
        record = {
            "settings": requested,
            "armed": armed,
            "calendarHash": None if cleared_zone else calendar_hash(entries),
        }
        content += SOLAR + json.dumps(record, separators=(",", ":")) + "\n"
    path.parent.mkdir(mode=0o755, exist_ok=True)
    was_armed = (
        ctl("show", "-p", "UnitFileState", "--value", unit) == "enabled"
    )
    try:
        if not armed:
            ctl("disable", "--now", unit)
        replace(path, content)
        ctl("daemon-reload")
        effective = ctl("cat", unit)
        if requested.get("solar") and (requested["times"] or dates):
            expected, _ = timer_calendar(content)
            actual_calendar, _ = timer_calendar(effective)
            matches = expected == actual_calendar
        else:
            matches = daily_times(effective)[:2] == (
                requested["times"],
                requested["timezone"],
            )
        if not matches:
            raise RuntimeError("An administrator override takes precedence.")
        if armed:
            ctl("enable", unit)
            ctl("restart", unit)
        actual = state(unit)
        if actual != requested:
            raise RuntimeError("Systemd did not apply the requested schedule.")
        return actual
    except Exception:
        if old is None:
            path.unlink(missing_ok=True)
        else:
            replace(path, old)
        ctl("daemon-reload")
        if was_armed:
            ctl("enable", unit)
            ctl("restart", unit)
        else:
            ctl("disable", "--now", unit)
        raise


def serve(user: str) -> None:
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]*", user):
        raise ValueError("Unsupported camera username.")
    pwd.getpwnam(user)
    unit = f"sony-pi-capture@{user}.timer"
    with socket.socket(fileno=3) as listener:
        # systemd keeps the socket and starts this again for the next request.
        listener.settimeout(IDLE_SECONDS)
        while True:
            try:
                conn, _ = listener.accept()
            except TimeoutError:
                return
            with conn:
                conn.settimeout(3)
                try:
                    with conn.makefile("rb") as stream:
                        line = stream.readline(16385)
                    if len(line) > 16384 or not line.endswith(b"\n"):
                        raise ValueError("Invalid schedule request.")
                    msg = json.loads(line)
                    if msg == {"action": "read"}:
                        response = schedule_response(unit, state(unit))
                    elif isinstance(msg, dict) and set(msg) == {
                        "triggerMicros"
                    }:
                        micros = msg["triggerMicros"]
                        if type(micros) is not int or not 0 < micros < 10**16:
                            raise ValueError("Invalid capture trigger time.")
                        at = datetime.fromtimestamp(0, UTC) + timedelta(
                            microseconds=micros
                        )
                        response = {
                            "kind": capture_rule(
                                state(unit),
                                trigger_time(unit, at, datetime.now(UTC)),
                            )
                        }
                    elif msg == {"action": "test"}:
                        capture = unit.removesuffix(".timer") + ".service"
                        ctl("start", "--no-block", capture)
                        response = {"queued": True}
                    elif msg == {"action": "refresh"}:
                        current = state(unit)
                        if current["enabled"] and current.get("solar"):
                            update(unit, current, refresh=True)
                        response = {"ok": True}
                    elif isinstance(msg, dict) and set(msg) == {"preview"}:
                        settings = validate(msg["preview"])
                        now = datetime.now(UTC)
                        occurrences = solar_occurrences(settings, now)
                        response = {
                            "location": settings.get("location"),
                            "facing": settings.get("facing"),
                            "timezone": settings["timezone"],
                            "tomorrowSun": tomorrow_sun(settings, now),
                            "solarNext": [
                                int(dates[0].timestamp()) if dates else None
                                for dates in occurrences
                            ],
                            "solarPosition": solar_positions(
                                settings, occurrences
                            ),
                        }
                    elif isinstance(msg, dict) and set(msg) == {"update"}:
                        response = schedule_response(
                            unit, update(unit, msg["update"])
                        )
                    else:
                        raise ValueError("Invalid schedule request.")
                except (
                    OSError,
                    ValueError,
                    RuntimeError,
                    subprocess.SubprocessError,
                ) as exc:
                    response = {"error": str(exc)}
                try:
                    conn.sendall(json.dumps(response).encode() + b"\n")
                except OSError:
                    pass


def refresh_schedule(user: str) -> None:
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(120)
        client.connect(f"/run/sony-pi-schedule-{user}.sock")
        client.sendall(b'{"action":"refresh"}\n')
        with client.makefile("rb") as stream:
            result = json.loads(stream.readline(8192))
        if not result.get("ok"):
            raise RuntimeError(result.get("error", "Schedule refresh failed."))


if __name__ == "__main__":
    if sys.argv[1] == "--refresh":
        refresh_schedule(sys.argv[2])
    else:
        serve(sys.argv[1])
