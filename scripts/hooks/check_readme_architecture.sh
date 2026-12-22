#!/usr/bin/env bash
# Pre-commit hook: keep README.md's Architecture diagram and timelapse streams
# synchronized with actual services, systemd units, and stream definitions.

set -euo pipefail

root="."
while [ "$#" -gt 0 ]; do
    case "$1" in
        --root)
            shift
            if [ "$#" -eq 0 ]; then
                echo "Missing value for --root." >&2
                exit 2
            fi
            root="$1"
            ;;
        --root=*)
            root="${1#--root=}"
            ;;
        *)
            echo "Unexpected argument: $1" >&2
            exit 2
            ;;
    esac
    shift
done

exec python3 - "$root" <<'PY'
from pathlib import Path
import ast
import re
import subprocess
import sys

root = Path(sys.argv[1]).resolve()

# Map each architectural service/unit file to the Mermaid node ID that
# represents it in README.md's `## Architecture` diagram.
COMPONENT_MAP: dict[str, str] = {
    "camera/camera.py": "Camera",
    "camera/settings.py": "Camera",
    "camera/sony-pi-camera@.service": "Camera",
    "camera/sony-pi-camera@.socket": "Camera",
    "camera/rust_preview.py": "Worker",
    "camera/rust-preview/Cargo.toml": "Worker",
    "camera/schedule.py": "Schedule",
    "camera/sony-pi-schedule@.service": "Schedule",
    "camera/sony-pi-schedule@.socket": "Schedule",
    "camera/sony-pi-solar-refresh@.service": "Solar",
    "camera/sony-pi-solar-refresh@.timer": "Solar",
    "camera/scheduled_capture.py": "Timer",
    "camera/sony-pi-capture@.service": "Timer",
    "camera/sony-pi-capture@.timer": "Timer",
    "camera/timelapse.py": "Timelapse",
    "camera/sidedoor/web/archive.mjs": "Timelapse",
    "camera/transfer.py": "FTPS",
    "camera/pi-camera-transfer@.service": "FTPS",
    "camera/publish-lan-name.sh": "LanName",
    "camera/sony-pi-lan-name@.service": "LanName",
    "camera/sidedoor/web/relay.mjs": "Relay",
    "camera/sony-pi-public-viewer@.service": "Relay",
    "camera/sidedoor/web/server.mjs": "Viewer",
    "camera/sidedoor/web/camera.mjs": "Viewer",
    "camera/sidedoor/web/stream.mjs": "Viewer",
    "camera/sony-pi-viewer@.service": "Viewer",
    "camera/sidedoor/advice.mjs": "AI",
    "camera/sidedoor/ai-cli.mjs": "AI",
    "camera/sidedoor/ai-config.mjs": "AI",
}

ARCH_FILE_PATTERNS = (
    re.compile(r"^camera/[^/]+\.(?:service|timer|socket)$"),
    re.compile(r"^camera/[^/]+\.py$"),
    re.compile(r"^camera/publish-lan-name\.sh$"),
    re.compile(r"^camera/rust-preview/Cargo\.toml$"),
    re.compile(r"^camera/sidedoor/(?!eslint\.config\.mjs$)[^/]+\.mjs$"),
    re.compile(r"^camera/sidedoor/web/[^/]+\.mjs$"),
)


def list_files(repo_root: Path) -> set[str]:
    if (repo_root / ".git").exists():
        res = subprocess.run(
            ["git", "-C", str(repo_root), "ls-files"],
            capture_output=True,
            text=True,
            check=True,
        )
        return {line for line in res.stdout.splitlines() if line}
    return {
        p.relative_to(repo_root).as_posix()
        for p in repo_root.rglob("*")
        if p.is_file()
        and "node_modules" not in p.parts
        and "target" not in p.parts
        and ".venv" not in p.parts
    }


def extract_architecture_mermaid(readme_text: str) -> str | None:
    section = re.search(
        r"^## Architecture\s*$(.*?)(?:^## |\Z)",
        readme_text,
        re.MULTILINE | re.DOTALL,
    )
    if not section:
        return None
    block = re.search(
        r"```mermaid\s*\n(.*?)```",
        section.group(1),
        re.DOTALL,
    )
    return block.group(1) if block else None


errors: list[str] = []
files = list_files(root)
arch_files = {
    path
    for path in files
    if any(pattern.fullmatch(path) for pattern in ARCH_FILE_PATTERNS)
}

unmapped = sorted(arch_files - set(COMPONENT_MAP))
for path in unmapped:
    errors.append(
        f"Unmapped architectural file '{path}'. Update README.md's "
        "## Architecture Mermaid diagram and register it in "
        "scripts/hooks/check_readme_architecture.sh."
    )

stale = sorted(set(COMPONENT_MAP) - arch_files)
for path in stale:
    errors.append(
        f"Mapped architectural file '{path}' no longer exists. Remove it from "
        "scripts/hooks/check_readme_architecture.sh and update README.md's "
        "## Architecture diagram if needed."
    )

readme_path = root / "README.md"
if not readme_path.is_file():
    errors.append("README.md is missing.")
    readme_text = ""
else:
    readme_text = readme_path.read_text(encoding="utf-8")

mermaid = extract_architecture_mermaid(readme_text)
if mermaid is None:
    errors.append(
        "README.md must contain a ## Architecture section with a ```mermaid "
        "flowchart block."
    )
else:
    if not re.search(r"^\s*(?:flowchart|graph)\s+\w+", mermaid, re.MULTILINE):
        errors.append(
            "README.md's ## Architecture mermaid block must start with a "
            "flowchart or graph directive."
        )
    defined_nodes = set(re.findall(r"\b([A-Za-z][A-Za-z0-9_]*)\s*\[", mermaid))
    required_nodes = sorted(set(COMPONENT_MAP.values()))
    missing_nodes = [n for n in required_nodes if n not in defined_nodes]
    for node in missing_nodes:
        backing = sorted(k for k, v in COMPONENT_MAP.items() if v == node)
        errors.append(
            f"README.md ## Architecture diagram is missing node '{node}' "
            f"(backed by {', '.join(backing)})."
        )

def extract_timelapse_streams(timelapse_path: Path) -> set[str]:
    tree = ast.parse(timelapse_path.read_text(encoding="utf-8"))
    for node in tree.body:
        target = None
        value = None
        if isinstance(node, ast.AnnAssign) and isinstance(
            node.target, ast.Name
        ):
            target, value = node.target.id, node.value
        elif (
            isinstance(node, ast.Assign)
            and len(node.targets) == 1
            and isinstance(node.targets[0], ast.Name)
        ):
            target, value = node.targets[0].id, node.value
        if target == "STREAM_DEFS" and value is not None:
            defs = ast.literal_eval(value)
            return {item[0] for item in defs}
    return set()


# Keep daily timelapse stream IDs synced across timelapse.py, archive.mjs,
# and README.md.
timelapse_py = root / "camera/timelapse.py"
archive_mjs = root / "camera/sidedoor/web/archive.mjs"
if timelapse_py.is_file() and archive_mjs.is_file():
    ar_text = archive_mjs.read_text(encoding="utf-8")
    py_streams = extract_timelapse_streams(timelapse_py)
    ar_match = re.search(r"TIMELAPSE_IDS\s*=\s*new Set\(\[(.*?)\]\)", ar_text)
    if py_streams and ar_match:
        js_streams = set(re.findall(r"'([a-z0-9_-]+)'", ar_match.group(1)))
        if py_streams != js_streams:
            errors.append(
                f"Timelapse streams diverge: timelapse.py={sorted(py_streams)} "
                f"vs archive.mjs={sorted(js_streams)}."
            )
        for stream_id in sorted(py_streams):
            if f"`{stream_id}`" not in readme_text:
                errors.append(
                    f"Timelapse stream `{stream_id}` is not documented in "
                    "README.md."
                )

if errors:
    print("README architecture check failed:", file=sys.stderr)
    for err in errors:
        print(f"  - {err}", file=sys.stderr)
    sys.exit(1)
PY
