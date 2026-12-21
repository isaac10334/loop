"""Build the standalone Component and pin both material variants. Trusted inputs only."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess

ROOT = Path(__file__).resolve().parent
TARGET = "wasm32-wasip2"
WASI = {f"wasi:{name}@0.2.9" for name in (
    "io/poll", "io/error", "io/streams", "clocks/monotonic-clock",
    "cli/stdout", "cli/stderr", "cli/stdin", "cli/environment", "cli/exit",
    "cli/terminal-input", "cli/terminal-output", "cli/terminal-stdin",
    "cli/terminal-stdout", "cli/terminal-stderr",
)}
IMPORTS = WASI | {"loopkit:runtime/gpu@0.1.0"}


def build(guest):
    subprocess.run(["cargo", "build", "--workspace", "--release", "--locked", "--target", TARGET],
                   cwd=ROOT, check=True)
    result = subprocess.check_output(["cargo", "metadata", "--locked", "--no-deps", "--format-version=1"], cwd=ROOT)
    release = Path(json.loads(result)["target_directory"]) / TARGET / "release"
    shutil.copyfile(release / guest.name, guest)


def verify(guest):
    subprocess.run(["wasm-tools", "validate", guest], check=True)
    wit = json.loads(subprocess.check_output(["wasm-tools", "component", "wit", "--json", guest]))
    [world] = wit["worlds"]
    for direction, expected in [("imports", IMPORTS), ("exports", {"loopkit:runtime/application@0.1.0"})]:
        actual = set()
        for item in world[direction].values():
            interface = wit["interfaces"][item["interface"]["id"]]
            package = wit["packages"][interface["package"]]["name"]
            name, version = package.split("@")
            actual.add(f"{name}/{interface['name']}@{version}")
        if actual != expected:
            raise ValueError(f"unexpected Component {direction}: {actual ^ expected}")


def shader(*names):
    return "\n".join((ROOT / "shaders" / f"{name}.wgsl").read_text(encoding="utf-8") for name in names)


def bindings(*pairs):
    resources = {"texture": "texture", "storage-texture": "texture", "sampler": "sampler"}
    return [{"binding": slot, "type": kind, resources.get(kind, "buffer"): index}
            for slot, (kind, index) in enumerate(pairs)]


def program(width, height, material):
    camera = ("uniform", 0)
    tiles = ((width + 15) // 16) * ((height + 15) // 16)
    return {
        "version": 1, "width": width, "height": height,
        "buffers": [
            {"size": 112, "usage": ["uniform", "copy-dst"]},
            {"size": 128 * 16, "usage": ["storage", "copy-dst"]},
            {"size": 32, "usage": ["uniform", "copy-dst"]},
            {"size": 16, "usage": ["storage", "indirect", "copy-dst"]},
            {"size": tiles * 8, "usage": ["storage"]},
            {"size": 96 * 4, "usage": ["storage", "copy-dst"]},
        ],
        "textures": [{"size": size, "usage": ["storage", "sampled"]}
                     for size in ([96, 64, 64], [128, 96, 96])],
        "samplers": ["linear"],
        "shaders": [shader("field"), shader("view", "cull"), shader("view", "landscape"),
                    shader("view", material, "march"), shader("view", "overlay")],
        "pipelines": [
            *({"kind": "compute", "shader": 0, "entry": "generate",
               "bindings": bindings(("uniform", 2), ("read-only-storage", 1), ("storage-texture", level), ("storage", 5))}
              for level in (0, 1)),
            {"kind": "compute", "shader": 1, "entry": "cull",
             "bindings": bindings(camera, ("storage", 3), ("storage", 4), ("read-only-storage", 5))},
            {"kind": "render", "shader": 2, "vertex": "fullscreen", "fragment": "landscape",
             "depth": True, "bindings": bindings(camera)},
            {"kind": "render", "shader": 3, "vertex": "tile", "fragment": "march", "depth": True,
             "bindings": bindings(camera, ("read-only-storage", 4), ("texture", 0), ("texture", 1), ("sampler", 0))},
            {"kind": "render", "shader": 4, "vertex": "fullscreen", "fragment": "overlay",
             "depth": True, "bindings": bindings(camera)},
        ],
    }


def pin(file):
    return f'file = "{file.name}"\nsha256 = "{hashlib.sha256(file.read_bytes()).hexdigest()}"\n'


def package(out, width, height, guest, stem, material):
    gpu = out / f"{stem}.json"
    gpu.write_bytes((json.dumps(program(width, height, material), indent=2) + "\n").encode())
    manifest = 'version = 1\nroot = "app"\n\n[program]\n' + pin(gpu)
    manifest += '\n[[component]]\nid = "app"\n' + pin(guest) + '[component.bindings]\n'
    manifest += ''.join(f'"{key}" = "$host"\n' for key in sorted(IMPORTS))
    plan = out / f"{stem}.loop.toml"
    plan.write_bytes(manifest.encode())
    print(plan, hashlib.sha256(plan.read_bytes()).hexdigest())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "out")
    parser.add_argument("--width", type=int, default=768)
    parser.add_argument("--height", type=int, default=432)
    parser.add_argument("--skip-build", action="store_true", help="reuse the existing guest in --out")
    parser.add_argument("--copy-wit-from", type=Path, metavar="CONTRACTS")
    args = parser.parse_args()
    if not all(1 <= d <= 4096 for d in (args.width, args.height)):
        parser.error("dimensions must be 1..4096")
    if args.copy_wit_from:
        if args.skip_build:
            parser.error("cannot change WIT without rebuilding")
        shutil.copyfile(args.copy_wit_from / "composed-volume/wit/volume.wit", ROOT / "wit/volume.wit")
        shutil.copyfile(args.copy_wit_from / "runtime/wit/runtime.wit", ROOT / "wit/deps/runtime/runtime.wit")
    args.out.mkdir(parents=True, exist_ok=True)
    guest = args.out / "volume_app.wasm"
    if not args.skip_build:
        build(guest)
    verify(guest)
    for stem, material in [("volume", "sandstone"), ("azurite", "azurite")]:
        package(args.out, args.width, args.height, guest, stem, material)


if __name__ == "__main__":
    main()
