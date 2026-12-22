"""Run on an ephemeral Linux runner after a fresh camera service install."""

import json
import os
import subprocess
import time
from datetime import UTC, datetime, timedelta
from http.client import HTTPConnection
from pathlib import Path

# Stands in for the camera's USB process. Closing a session takes a moment.
STAND_IN = Path.home() / "stand-in-camera"
SESSION_CLOSED = Path.home() / "session-closed"
STAND_IN_SOURCE = f"""#!/usr/bin/python3
import struct, sys, time
from pathlib import Path
frame = struct.pack("<III", 4, 10, 0) + bytes((255, 216, 255, 217))
while sys.stdin.buffer.read(1) == b"P":
    sys.stdout.buffer.write(frame)
    sys.stdout.flush()
time.sleep(1)
Path({str(SESSION_CLOSED)!r}).touch()
"""


def request(token: str, schedule: dict | None = None) -> dict:
    http = HTTPConnection("127.0.0.1", 8765, timeout=15)
    try:
        http.request(
            "GET" if schedule is None else "POST",
            "/api/schedule",
            None if schedule is None else json.dumps(schedule),
            headers={
                "Origin": "http://127.0.0.1:8765",
                "Content-Type": "application/json",
                "X-Camera-Token": token,
            },
        )
        response = http.getresponse()
        result = json.loads(response.read())
        if response.status != 200:
            raise RuntimeError(f"HTTP {response.status}: {result}")
        return result
    finally:
        http.close()


def state(unit: str) -> str:
    result = subprocess.run(
        ["systemctl", "is-active", unit], capture_output=True, text=True
    )
    return result.stdout.strip()


def wait_until_asleep(service: str) -> None:
    for _ in range(100):
        if state(service) == "inactive":
            return
        time.sleep(0.2)
    raise RuntimeError(f"{service} is still {state(service)}.")


def stop_during_live_view(token: str, service: str) -> None:
    """systemd may only kill the USB process after it closed its session."""
    http = HTTPConnection("127.0.0.1", 8765, timeout=15)
    http.request("GET", "/api/preview", headers={"X-Camera-Token": token})
    assert http.getresponse().status == 200
    http.close()
    assert not SESSION_CLOSED.exists()
    subprocess.run(["sudo", "systemctl", "stop", service], check=True)
    assert SESSION_CLOSED.exists(), "The live view session was cut off."
    assert state(service) == "inactive", state(service)


def main() -> None:
    if os.getenv("RUNNER_ENVIRONMENT") != "github-hosted":
        raise SystemExit("This check requires a disposable GitHub runner.")
    STAND_IN.write_text(STAND_IN_SOURCE)
    STAND_IN.chmod(0o755)
    key = Path.home() / ".config/sony-pi-camera/camera-token"
    for _ in range(50):
        try:
            original = request(key.read_text().strip())
            break
        except (FileNotFoundError, ConnectionRefusedError):
            time.sleep(0.2)
    else:
        raise RuntimeError("The test dashboard did not start.")
    assert original["enabled"] is False
    token = key.read_text().strip()
    later = datetime.now(UTC) + timedelta(hours=6)
    times = [later.strftime("%H:%M")]
    schedule = {"enabled": True, "times": times, "timezone": "UTC"}
    unit = f"sony-pi-capture@{os.environ['USER']}.timer"
    try:
        request(token, schedule)
        current = request(token)
        assert all(current[k] == v for k, v in schedule.items()), current
        assert current["nextCaptureAt"] > 0, current
        subprocess.run(["systemctl", "is-active", "--quiet", unit], check=True)
        subprocess.run(
            ["systemctl", "is-enabled", "--quiet", unit], check=True
        )
        updated_time = (later + timedelta(hours=1)).strftime("%H:%M")
        updated = request(token, schedule | {"times": [updated_time]})
        assert updated["times"] == [updated_time], updated
        assert updated["nextCaptureAt"] > current["nextCaptureAt"], updated
        solar = request(
            token,
            schedule
            | {
                "location": {"latitude": 41.88, "longitude": -87.63},
                "solar": [{"event": "sunrise", "offset": 10}],
            },
        )
        assert solar["solarNext"][0] > 0, solar
        assert solar["nextCaptureAt"] > 0, solar
        assert request(token)["solar"] == solar["solar"], solar
    finally:
        request(token, {**schedule, "enabled": False, "times": []})
    cleared = request(token)
    assert cleared["enabled"] is False and cleared["times"] == [], cleared
    assert cleared["nextCaptureAt"] is None, cleared
    assert subprocess.run(
        ["systemctl", "is-active", "--quiet", unit]
    ).returncode
    dashboard = f"sony-pi-camera@{os.environ['USER']}"
    for _ in range(2):
        wait_until_asleep(f"{dashboard}.service")
        assert state(f"{dashboard}.socket") == "active"
        assert request(token)["times"] == []
        assert state(f"{dashboard}.service") == "active"
    stop_during_live_view(token, f"{dashboard}.service")


if __name__ == "__main__":
    main()
