"""Build the pointer probe offline and pin a new profile for review."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
# Reuse the sibling example's exact WASI import check and trap-only bindings.
sys.path.insert(0, str(ROOT.parent / "composed-filter"))
from build import APPLICATION, GPU, TARGET, component, pin, verify

POINTER = "loopkit:runtime/pointer@0.1.0"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path, help="new output directory")
    out = parser.parse_args().out
    if out.exists():
        parser.error(f"output already exists: {out}")

    subprocess.run(["cargo", "build", "--locked", "--offline", "--release",
                    "--target", TARGET], cwd=ROOT, check=True)
    metadata = subprocess.check_output(
        ["cargo", "metadata", "--locked", "--offline", "--format-version=1", "--no-deps"],
        cwd=ROOT,
    )
    release = Path(json.loads(metadata)["target_directory"]) / TARGET / "release"
    out.mkdir(parents=True)
    app = out / "pointer_probe.wasm"
    shutil.copyfile(release / app.name, app)
    verify(app, {GPU, POINTER}, APPLICATION)

    program = {
        "version": 1, "width": 960, "height": 540,
        "buffers": [{"size": 65536, "usage": ["storage", "copy-dst"]}],
        "shaders": [(ROOT / "display.wgsl").read_text(encoding="utf-8")],
        "pipelines": [{
            "kind": "render", "shader": 0, "vertex": "fullscreen", "fragment": "present",
            "bindings": [{"binding": 0, "buffer": 0, "type": "read-only-storage"}],
        }],
    }
    program_file = out / "program.json"
    program_file.write_bytes((json.dumps(program, indent=2) + "\n").encode())
    profile = 'version = 1\nroot = "app"\n\n[program]\n' + pin(program_file)
    profile += component("app", app, {GPU: "$host", POINTER: "$host"})
    path = out / "probe.loop.toml"
    path.write_bytes(profile.encode())
    shutil.copyfile(ROOT / "attend.py", out / "attend.py")
    print(path)


if __name__ == "__main__":
    main()
