"""Run a trusted Rust host with only the app bytes pinned by a reviewed profile."""

import argparse
import hashlib
from pathlib import Path
import subprocess
import tomllib

ROOT = Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("profile", type=Path, nargs="?", default=ROOT.parent / "out/filter.loop.toml")
args = parser.parse_args()
profile = tomllib.loads(args.profile.read_text(encoding="utf-8"))
[app] = [node for node in profile["component"] if node["id"] == profile["root"]]
if app["file"] != "filter_app.wasm":
    parser.error("expected filter_app.wasm as root")
component = (args.profile.parent / "filter_app.wasm").read_bytes()
pin = hashlib.sha256(component).hexdigest()
if pin != app["sha256"]:
    parser.error("app SHA-256 differs from profile")
print(f"filter_app.wasm sha256={pin}", flush=True)
subprocess.run(["cargo", "run", "--locked"], cwd=ROOT, input=component, check=True)
