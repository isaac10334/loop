"""Build the GPU-only Component and pin the flight and diagnostic profiles."""
import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parents[1] / "composed-volume"))
from build import TARGET, bindings, package, verify


def shader(*parts):
    return "\n".join((ROOT / "shaders" / f"{part}.wgsl").read_text(encoding="utf8")
                     for part in parts)


def program(width, height, fragment):
    params = ("uniform", 0)
    fields = (params, ("texture", 0), ("texture", 1))
    return {
        "version": 1, "width": width, "height": height,
        "buffers": [{"size": 16, "usage": ["uniform", "copy-dst"]}],
        "textures": [{"size": [w, h, 1], "usage": ["sampled", "storage"]}
                     for w, h in ((4096, 4096), (4096, 4096), (1024, 512))],
        "shaders": [shader("generate"), shader("terrain", "reduce"),
                    shader("terrain", "view", fragment)],
        "pipelines": [
            *({"kind": "compute", "shader": 0, "entry": "generate",
               "bindings": bindings(params, ("storage-texture", tile))} for tile in (0, 1)),
            {"kind": "compute", "shader": 1, "entry": "reduce",
             "bindings": bindings(*fields, ("storage-texture", 2))},
            {"kind": "render", "shader": 2, "vertex": "fullscreen", "fragment": "display",
             "bindings": bindings(*fields, ("texture", 2))},
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "out")
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    guest = args.out / "tidefall_resident.wasm"
    subprocess.run(["cargo", "build", "--offline", "--locked", "--release", "--target", TARGET],
                   check=True, cwd=ROOT)
    metadata = subprocess.check_output(["cargo", "metadata", "--offline", "--locked",
                                        "--no-deps", "--format-version=1"], cwd=ROOT)
    shutil.copyfile(Path(json.loads(metadata)["target_directory"]) / TARGET / "release" / guest.name, guest)
    verify(guest)
    package(args.out, guest, "pages", program(128, 192, "pages"))
    package(args.out, guest, "flight", program(1920, 1080, "flight"))
    for tile, name in enumerate(("without-east", "without-west")):
        layout = program(1920, 1080, "flight")
        layout["pipelines"][tile]["shader"] = len(layout["shaders"])
        layout["shaders"].append(shader("ocean"))
        package(args.out, guest, name, layout)


if __name__ == "__main__":
    main()
