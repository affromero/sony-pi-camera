"""Exercise the settings a camera operator can read and save."""

import getpass
import json
import socket
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest import mock

from camera import schedule

ROOT = Path(__file__).resolve().parents[1] / "camera"
UNIT = "sony-pi-capture@operator.timer"
# Hands over the open socket the way systemd does.
LIKE_SYSTEMD = """
import os, sys
os.dup2(int(sys.argv[1]), 3)
from camera import schedule
schedule.IDLE_SECONDS = 1
schedule.serve(sys.argv[2])
"""


class ScheduleTest(unittest.TestCase):
    def test_capture_badges_follow_the_rule_at_trigger_time(self):
        settings = {
            "enabled": True,
            "timezone": "UTC",
            "times": ["07:00"],
            "location": {"latitude": 41.88, "longitude": -87.63},
            "solar": [
                {"event": "sunrise", "offset": 30},
                {"event": "sunset", "offset": -15},
            ],
        }
        now = datetime(2026, 11, 29, tzinfo=UTC)
        sunrise, sunset = schedule.solar_occurrences(settings, now)
        for triggered, kind in (
            (sunrise[0], "sunrise"),
            (sunrise[0] + timedelta(seconds=1), "sunrise"),
            (sunset[0], "sunset"),
            (sunset[0] + timedelta(seconds=1), "sunset"),
            (now.replace(hour=7, second=0), "fixed"),
            (now.replace(hour=7, second=1), "fixed"),
            (now.replace(hour=8), "scheduled"),
        ):
            with self.subTest(kind=kind):
                self.assertEqual(
                    schedule.capture_rule(settings, triggered), kind
                )

    def test_trigger_time_prefers_live_timer_trigger_over_stale_timestamp(
        self,
    ):
        settings = {
            "enabled": True,
            "timezone": "America/Chicago",
            "times": [],
            "location": {"latitude": 41.8685236, "longitude": -87.624603},
            "solar": [
                {"event": "sunrise", "offset": 30},
                {"event": "sunset", "offset": -30},
            ],
        }
        sunrise_at = datetime(2026, 12, 9, 13, 36, 39, tzinfo=UTC)
        sunset_at = datetime(2026, 12, 9, 21, 49, 4, tzinfo=UTC)
        sunset_stamp = "Wed 2026-12-09 21:49:04 UTC"
        # Systemd 257 can report sunrise's timestamp again at sunset.
        with mock.patch.object(schedule, "ctl", return_value=sunset_stamp):
            resolved = schedule.trigger_time(
                UNIT, sunrise_at, sunset_at + timedelta(seconds=12)
            )
            self.assertEqual(resolved, sunset_at)
            self.assertEqual(
                schedule.capture_rule(settings, resolved), "sunset"
            )
            # Process startup several seconds after trigger resolves to timer.
            delayed_start = sunset_at + timedelta(seconds=12)
            resolved_delayed = schedule.trigger_time(
                UNIT, delayed_start, sunset_at + timedelta(seconds=20)
            )
            self.assertEqual(resolved_delayed, sunset_at)
            self.assertEqual(
                schedule.capture_rule(settings, resolved_delayed), "sunset"
            )
        # If the timer restarted mid-capture, keep the reported startup time.
        with mock.patch.object(schedule, "ctl", return_value="n/a"):
            self.assertEqual(
                schedule.trigger_time(
                    UNIT, sunset_at + timedelta(seconds=1), sunset_at
                ),
                sunset_at + timedelta(seconds=1),
            )
        self.assertIsNone(schedule.parse_timestamp("infinity"))

    def test_tomorrow_sun_uses_the_camera_date(self):
        settings = {
            "timezone": "America/Chicago",
            "location": {"latitude": 41.88, "longitude": -87.63},
        }
        now = datetime(2026, 11, 28, 1, tzinfo=UTC)
        self.assertIsNone(schedule.tomorrow_sun({}, now))
        outlook = schedule.tomorrow_sun(settings, now)
        assert outlook is not None
        self.assertEqual(outlook["date"], "2026-11-28")
        self.assertLess(outlook["sunrise"], outlook["sunset"])

    def test_solar_offsets_follow_the_sun_and_skip_unavailable_events(self):
        now = datetime(2026, 11, 27, 12, tzinfo=UTC)
        config = dict(
            enabled=True,
            times=[],
            timezone="America/Chicago",
            location={"latitude": 41.88, "longitude": -87.63},
            solar=[
                {"event": "sunrise", "offset": 0},
                {"event": "sunrise", "offset": 10},
                {"event": "sunset", "offset": -20},
            ],
        )
        rise, after, before = schedule.solar_occurrences(
            schedule.validate(config), now
        )
        self.assertEqual(after[0] - rise[0], timedelta(minutes=10))
        self.assertNotEqual(rise[0].time(), rise[1].time())
        self.assertGreater(before[0], rise[0])
        polar = config | {
            "location": {"latitude": 90, "longitude": 0},
            "solar": [{"event": "sunrise", "offset": 0}],
        }
        self.assertEqual(schedule.solar_occurrences(polar, now), [[]])

    def test_rejects_invalid_times_and_unit_directive_injection(self):
        data = dict(enabled=False, times=["12:30"], timezone="UTC")
        for change in (
            {"times": [], "enabled": True},
            {"times": ["24:10"]},
            {"times": ["12:30"] * 2},
            {"times": ["12:30\nOnBootSec=5s"]},
            {"timezone": "UTC\n[Install]"},
            {"timezone": "Unknown/Place"},
            {"enabled": 1},
            {"unit": "another.timer"},
        ):
            with self.subTest(change=change), self.assertRaises(ValueError):
                schedule.validate(data | change)

    def test_settings_persist_and_failed_updates_restore_admin_schedule(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            folder = root / (UNIT + ".d")
            folder.mkdir()
            admin = folder / "override.conf"
            original = "[Timer]\nOnCalendar=\nOnCalendar=*-*-* 18:00:00 UTC\n"
            admin.write_text(original)
            enabled = False
            fail_enable = False

            def systemctl(*args):
                nonlocal enabled
                if args[0] == "cat":
                    return (ROOT / "sony-pi-capture@.timer").read_text() + (
                        "".join(
                            p.read_text()
                            for p in sorted(folder.glob("*.conf"))
                        )
                    )
                if args[0] == "show":
                    file_state, active = (
                        ("enabled", "active")
                        if enabled
                        else ("disabled", "inactive")
                    )
                    return (
                        f"UnitFileState={file_state}\nActiveState={active}\n"
                        "NeedDaemonReload=no"
                    )
                if args[0] == "enable" and fail_enable:
                    raise RuntimeError("Enable failed")
                if args[0] in {"enable", "disable"}:
                    enabled = args[0] == "enable"
                return ""

            with (
                mock.patch.object(schedule, "UNIT_DIR", root),
                mock.patch.object(schedule, "ctl", side_effect=systemctl),
            ):
                self.assertEqual(schedule.state(UNIT)["times"], ["18:00"])
                saved = dict(
                    enabled=False,
                    times=["09:00", "19:00"],
                    timezone="America/Chicago",
                )
                self.assertEqual(schedule.update(UNIT, saved), saved)
                fail_enable = True
                with self.assertRaisesRegex(RuntimeError, "Enable failed"):
                    schedule.update(
                        UNIT, saved | {"enabled": True, "times": ["15:30"]}
                    )
                self.assertEqual(schedule.state(UNIT), saved)
                self.assertEqual(admin.read_text(), original)
                cleared = saved | {"times": []}
                self.assertEqual(schedule.update(UNIT, cleared), cleared)
                self.assertEqual(schedule.state(UNIT), cleared)
                self.assertEqual(schedule.update(UNIT, saved), saved)

    def test_service_sleeps_when_idle_and_starts_for_a_waiting_request(self):
        settings = {"enabled": False, "times": [], "timezone": "UTC"}
        with (
            tempfile.TemporaryDirectory() as directory,
            socket.socket(socket.AF_UNIX) as listener,
        ):
            path = str(Path(directory) / "schedule.sock")
            listener.bind(path)
            listener.listen()
            for _ in range(2):
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(15)
                    client.connect(path)
                    client.sendall(
                        json.dumps({"preview": settings}).encode() + b"\n"
                    )
                    service = subprocess.Popen(
                        [
                            *(sys.executable, "-c", LIKE_SYSTEMD),
                            *(str(listener.fileno()), getpass.getuser()),
                        ],
                        cwd=ROOT.parent,
                        pass_fds=(listener.fileno(),),
                    )
                    self.addCleanup(service.wait)
                    self.addCleanup(service.kill)
                    with client.makefile("rb") as stream:
                        answer = json.loads(stream.readline())
                self.assertEqual(answer["timezone"], "UTC")
                self.assertEqual(service.wait(timeout=15), 0)

    def test_custom_calendars_require_an_administrator(self):
        for value in ("Mon 12:00", "*-*-* 12:30:20 UTC"):
            with self.subTest(value=value), self.assertRaises(RuntimeError):
                schedule.daily_times("[Timer]\nOnCalendar=" + value)

    def test_reports_the_running_timers_next_capture(self):
        settings = dict(enabled=True, times=["08:00", "12:30"], timezone="UTC")
        with mock.patch.object(
            schedule, "ctl", return_value="Thu 1970-01-01 12:30:00 UTC"
        ):
            self.assertEqual(
                schedule.schedule_response(UNIT, settings)["nextCaptureAt"],
                45000,
            )

    def test_distinguishes_inherited_and_explicit_timezones(self):
        with mock.patch.object(
            schedule, "pi_timezone", return_value="Europe/London"
        ):
            self.assertTrue(
                schedule.daily_times("[Timer]\nOnCalendar=*-*-* 12:30")[2]
            )
            self.assertFalse(
                schedule.daily_times("[Timer]\nOnCalendar=*-*-* 12:30 UTC")[2]
            )

    def test_sun_elevation_rules_schedule_exact_angles_and_badge_as_sun(self):
        from astral import Observer
        from astral.sun import elevation as solar_elevation

        chicago = {"latitude": 41.88, "longitude": -87.63}
        settings = schedule.validate(
            {
                "enabled": True,
                "timezone": "America/Chicago",
                "times": [],
                "location": chicago,
                "facing": 90,
                "solar": [
                    {"event": "sun", "elevation": 5, "direction": "rising"},
                    {
                        "event": "sun",
                        "elevation": -4.0,
                        "direction": "setting",
                    },
                    {"event": "sun", "elevation": 40, "direction": "rising"},
                ],
            }
        )
        self.assertEqual(settings["facing"], 90.0)
        self.assertEqual(settings["solar"][0]["elevation"], 5.0)
        now = datetime(2026, 12, 15, 6, 0, tzinfo=UTC)
        occurrences = schedule.solar_occurrences(settings, now)
        rising5, setting_neg4, unreachable40 = occurrences
        self.assertTrue(rising5)
        self.assertTrue(setting_neg4)
        # In mid-December in Chicago solar noon peaks around 25 degrees.
        self.assertEqual(unreachable40, [])
        observer = Observer(**chicago)
        self.assertAlmostEqual(
            solar_elevation(observer, rising5[0]), 5.0, delta=0.15
        )
        self.assertAlmostEqual(
            solar_elevation(observer, setting_neg4[0]), -4.0, delta=0.15
        )
        self.assertEqual(schedule.capture_rule(settings, rising5[0]), "sun")
        self.assertEqual(
            schedule.capture_rule(
                settings, setting_neg4[0] + timedelta(seconds=1)
            ),
            "sun",
        )
        positions = schedule.solar_positions(settings, occurrences)
        assert positions[0] is not None
        assert positions[1] is not None
        self.assertAlmostEqual(positions[0]["elevation"], 5.0, delta=0.2)
        self.assertGreater(positions[0]["azimuth"], 115.0)
        self.assertLess(positions[0]["azimuth"], 140.0)
        self.assertAlmostEqual(positions[1]["elevation"], -4.0, delta=0.2)
        self.assertIsNone(positions[2])
        outlook = schedule.tomorrow_sun(settings, now)
        assert outlook is not None
        self.assertIsNotNone(outlook["noon"])
        self.assertLess(outlook["noonElevation"], 26.0)
        self.assertGreater(outlook["yearMaxElevation"], 70.0)
        self.assertLess(outlook["yearMinElevation"], 26.0)

    def test_validates_sun_angle_and_facing_boundaries(self):
        base = {
            "enabled": True,
            "timezone": "America/Chicago",
            "times": [],
            "location": {"latitude": 41.88, "longitude": -87.63},
        }
        normalized = schedule.validate(
            base
            | {
                "facing": 360,
                "solar": [
                    {"event": "sun", "elevation": -0.0, "direction": "rising"}
                ],
            }
        )
        self.assertEqual(normalized["facing"], 0.0)
        self.assertEqual(normalized["solar"][0]["elevation"], 0.0)
        for bad in (
            {
                "solar": [
                    {"event": "sun", "elevation": -19, "direction": "rising"}
                ]
            },
            {
                "solar": [
                    {"event": "sun", "elevation": 90, "direction": "rising"}
                ]
            },
            {"solar": [{"event": "sun", "elevation": 5, "direction": "noon"}]},
            {
                "solar": [
                    {"event": "sun", "elevation": 5, "direction": "rising"},
                    {"event": "sun", "elevation": 5.0, "direction": "rising"},
                ]
            },
            {
                "location": None,
                "solar": [
                    {"event": "sun", "elevation": 5, "direction": "rising"}
                ],
            },
            {"facing": -1, "times": ["08:00"]},
            {"facing": 361, "times": ["08:00"]},
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                schedule.validate(base | bad)

    def test_persists_sun_angle_and_facing_round_trip(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            folder = root / (UNIT + ".d")
            folder.mkdir()
            enabled = False

            def systemctl(*args):
                nonlocal enabled
                if args[0] == "cat":
                    return (ROOT / "sony-pi-capture@.timer").read_text() + (
                        "".join(
                            p.read_text()
                            for p in sorted(folder.glob("*.conf"))
                        )
                    )
                if args[0] == "show":
                    file_state, active = (
                        ("enabled", "active")
                        if enabled
                        else ("disabled", "inactive")
                    )
                    if "--value" in args:
                        return file_state
                    return (
                        f"UnitFileState={file_state}\nActiveState={active}\n"
                        "NeedDaemonReload=no"
                    )
                if args[0] in {"enable", "disable"}:
                    enabled = args[0] == "enable"
                return ""

            requested = {
                "enabled": True,
                "times": [],
                "timezone": "America/Chicago",
                "location": {"latitude": 41.88, "longitude": -87.63},
                "facing": 90.0,
                "solar": [
                    {"event": "sun", "elevation": 5.0, "direction": "rising"}
                ],
            }
            with (
                mock.patch.object(schedule, "UNIT_DIR", root),
                mock.patch.object(schedule, "ctl", side_effect=systemctl),
                mock.patch.object(
                    schedule, "pi_timezone", return_value="America/Chicago"
                ),
            ):
                applied = schedule.update(UNIT, requested)
                self.assertEqual(applied, requested)
                self.assertEqual(schedule.state(UNIT), requested)
