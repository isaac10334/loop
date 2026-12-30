"""Assemble a reviewable profile. This step never launches or grants access."""
import argparse
from hashlib import sha256
import json
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("scene", type=Path)
parser.add_argument("renderer", type=Path)
parser.add_argument("out", type=Path)
parser.add_argument("--hdr", action="store_true", help="Requires renderer feature hdr")
parser.add_argument("--chart", action="store_true", help="Replace gallery geometry with calibration triangles")
parser.add_argument("--size", choices=("640x360", "1280x720"), default="640x360")
args = parser.parse_args()
width, height = map(int, args.size.split("x"))
scene, renderer, out = args.scene, args.renderer, args.out


def shader(name):
    return Path(__file__).with_name(name).read_text(encoding="utf8")


out.mkdir()
buffers = []
bindings = []
for slot, size in enumerate([80, 192 * 48, 192 * 8, 64 * 64]):
    kind = "storage" if slot else "uniform"
    buffers.append({"size": size, "usage": [kind, "copy-dst"]})
    bindings.append({"binding": slot, "buffer": slot,
                     "type": "read-only-storage" if slot else "uniform"})
program = {
    "version": 1, "width": width, "height": height, "buffers": buffers,
    "shaders": [shader("gallery.wgsl")],
    "pipelines": [{"kind": "render", "shader": 0, "vertex": "vs",
                   "fragment": "fs", "depth": True, "bindings": bindings}],
}
if args.hdr:
    color = shader("color.wgsl")
    program["version"] = 2
    program["shaders"][0] += color + shader("hdr.wgsl")
    program["pipelines"][0]["fragment"] = "scene_fs"
    program["shaders"].append(color + shader("resolve.wgsl"))
    program["pipelines"].append({
        "kind": "render", "shader": 1, "vertex": "vs", "fragment": "fs",
        "depth": False, "bindings": [{"type": "scene-color", "binding": 0}],
    })

if args.chart:
    extent = f"const extent = vec2f({width}, {height});\n"
    program["shaders"][0] = shader("color.wgsl") + extent + shader("chart.wgsl")


def pin(name, data):
    (out / name).write_bytes(data)
    return f'file = "{name}"\nsha256 = "{sha256(data).hexdigest()}"'


profile = ['version = 1', 'root = "renderer"', '[program]',
           pin("program.json", json.dumps(program, indent=2).encode())]
for node, path in (("scene", scene), ("renderer", renderer)):
    wasm = path.read_bytes()
    profile.extend(["[[component]]", f'id = "{node}"', pin(node + ".wasm", wasm),
                    "[component.bindings]"])
    if node == "renderer":
        for name in ("simulation", "viewport", "stream-v1"):
            profile.append(f'"loopkit:game/{name}@0.1.0" = "scene"')
        profile.append('"loopkit:runtime/gpu@0.1.0" = "$host"')
    # Rust 1.98 P2 adapter. Binding a name does not grant ambient access.
    for port in ("io/poll", "clocks/monotonic-clock", "io/error", "io/streams",
                 "cli/stdout", "cli/stderr", "cli/stdin", "cli/environment",
                 "cli/exit", "cli/terminal-input", "cli/terminal-output",
                 "cli/terminal-stdin", "cli/terminal-stdout", "cli/terminal-stderr"):
        profile.append(f'"wasi:{port}@0.2.9" = "$host"')
(out / "gallery.loop.toml").write_bytes(("\n".join(profile) + "\n").encode())
