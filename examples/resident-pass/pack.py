"""Assemble a reviewable profile. This step never launches or grants access."""
from hashlib import sha256
import json
from pathlib import Path
import sys

scene, renderer, out = map(Path, sys.argv[1:])
out.mkdir()
buffers = []
bindings = []
for slot, size in enumerate([80, 192 * 48, 192 * 8, 64 * 64]):
    kind = "storage" if slot else "uniform"
    buffers.append({"size": size, "usage": [kind, "copy-dst"]})
    bindings.append({"binding": slot, "buffer": slot,
                     "type": "read-only-storage" if slot else "uniform"})
program = {
    "version": 1, "width": 640, "height": 360, "buffers": buffers,
    "shaders": [Path(__file__).with_name("gallery.wgsl").read_text(encoding="utf8")],
    "pipelines": [{"kind": "render", "shader": 0, "vertex": "vs",
                   "fragment": "fs", "depth": True, "bindings": bindings}],
}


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
