"""Verify the README architecture pre-commit hook catches real drift."""

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / "scripts/hooks/check_readme_architecture.sh"


def copy_repo_snapshot(dest: Path) -> None:
    shutil.copy2(ROOT / "README.md", dest / "README.md")
    for rel in (
        "camera/camera.py",
        "camera/settings.py",
        "camera/sony-pi-camera@.service",
        "camera/sony-pi-camera@.socket",
        "camera/rust_preview.py",
        "camera/rust-preview/Cargo.toml",
        "camera/schedule.py",
        "camera/sony-pi-schedule@.service",
        "camera/sony-pi-schedule@.socket",
        "camera/sony-pi-solar-refresh@.service",
        "camera/sony-pi-solar-refresh@.timer",
        "camera/scheduled_capture.py",
        "camera/sony-pi-capture@.service",
        "camera/sony-pi-capture@.timer",
        "camera/timelapse.py",
        "camera/sidedoor/web/archive.mjs",
        "camera/transfer.py",
        "camera/pi-camera-transfer@.service",
        "camera/publish-lan-name.sh",
        "camera/sony-pi-lan-name@.service",
        "camera/sidedoor/web/relay.mjs",
        "camera/sony-pi-public-viewer@.service",
        "camera/sidedoor/web/server.mjs",
        "camera/sidedoor/web/camera.mjs",
        "camera/sidedoor/web/stream.mjs",
        "camera/sony-pi-viewer@.service",
        "camera/sidedoor/advice.mjs",
        "camera/sidedoor/ai-cli.mjs",
        "camera/sidedoor/ai-config.mjs",
    ):
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ROOT / rel, target)


class ArchitectureHookTest(unittest.TestCase):
    def test_current_repository_passes_architecture_check(self):
        result = subprocess.run(
            [str(HOOK), "--root", str(ROOT)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_flags_new_unmapped_systemd_unit(self):
        with tempfile.TemporaryDirectory() as tmp:
            snap = Path(tmp)
            copy_repo_snapshot(snap)
            (snap / "camera/sony-pi-motion@.service").write_text("[Unit]\n")
            result = subprocess.run(
                [str(HOOK), "--root", str(snap)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("sony-pi-motion@.service", result.stderr)

    def test_flags_missing_mermaid_component_node(self):
        with tempfile.TemporaryDirectory() as tmp:
            snap = Path(tmp)
            copy_repo_snapshot(snap)
            readme = snap / "README.md"
            readme.write_text(
                readme.read_text(encoding="utf-8").replace(
                    "Timelapse[Cache and daily timelapse]",
                    "RemovedNode[Something else]",
                ),
                encoding="utf-8",
            )
            result = subprocess.run(
                [str(HOOK), "--root", str(snap)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("missing node 'Timelapse'", result.stderr)

    def test_flags_undocumented_timelapse_stream(self):
        with tempfile.TemporaryDirectory() as tmp:
            snap = Path(tmp)
            copy_repo_snapshot(snap)
            readme = snap / "README.md"
            readme.write_text(
                readme.read_text(encoding="utf-8").replace("`sun`", "`other`"),
                encoding="utf-8",
            )
            result = subprocess.run(
                [str(HOOK), "--root", str(snap)],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Timelapse stream `sun`", result.stderr)
