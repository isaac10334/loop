"""Build and pin one selected graph. Use only with trusted author inputs."""

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess

from oracle import HEIGHT, PROVIDERS, SHADERS, WIDTH, expected

ROOT = Path(__file__).resolve().parent
TARGET = "wasm32-wasip2"
PALETTE = "filter:tones/palette@1.0.0"
GPU = "loopkit:runtime/gpu@0.1.0"
LOOKUP = "loopkit:runtime/lookup@0.1.0"
APPLICATION = "loopkit:runtime/application@0.1.0"
# A change in compiler-generated imports requires review. No ambient WASI grants.
WASI = {f"wasi:{name}@0.2.9" for name in (
    "io/poll", "io/error", "io/streams", "clocks/monotonic-clock",
    "cli/stdout", "cli/stderr", "cli/stdin", "cli/environment", "cli/exit",
    "cli/terminal-input", "cli/terminal-output", "cli/terminal-stdin",
    "cli/terminal-stdout", "cli/terminal-stderr",
)}


def build(out):
    subprocess.run(["cargo", "build", "--locked", "--workspace", "--release",
                    "--target", TARGET], cwd=ROOT, check=True)
    metadata = subprocess.check_output(
        ["cargo", "metadata", "--locked", "--format-version=1", "--no-deps"], cwd=ROOT
    )
    release = Path(json.loads(metadata)["target_directory"]) / TARGET / "release"
    for guest in ("app", *PROVIDERS):
        shutil.copyfile(release / f"filter_{guest}.wasm", out / f"filter_{guest}.wasm")


def verify(file, imports, export):
    subprocess.run(["wasm-tools", "validate", file], check=True)
    wit = json.loads(subprocess.check_output(["wasm-tools", "component", "wit", "--json", file]))
    [world] = wit["worlds"]
    for direction, required in [("imports", WASI | imports), ("exports", {export})]:
        actual = set()
        for item in world[direction].values():
            interface = wit["interfaces"][item["interface"]["id"]]
            package = wit["packages"][interface["package"]]["name"]
            name, version = package.split("@")
            actual.add(f"{name}/{interface['name']}@{version}")
        if actual != required:
            raise ValueError(f"{file.name}: unexpected {direction} change: {actual ^ required}")


def shader(name):
    return (ROOT / "shaders" / f"{name}.wgsl").read_text(encoding="utf-8")


def program(variant):
    return {
        "version": 1, "width": WIDTH, "height": HEIGHT,
        "buffers": [
            {"size": 16, "usage": ["uniform", "copy-dst"]},
            {"size": WIDTH * HEIGHT * 4, "usage": ["storage", "copy-dst"]},
            {"size": WIDTH * HEIGHT * 4, "usage": ["storage"]},
        ],
        "shaders": [shader("blur"), shader("fullscreen") + "\n" + shader(variant)],
        "pipelines": [
            {"kind": "compute", "shader": 0, "entry": "blur", "bindings": [
                {"binding": 0, "buffer": 0, "type": "uniform"},
                {"binding": 1, "buffer": 1, "type": "read-only-storage"},
                {"binding": 2, "buffer": 2, "type": "storage"},
            ]},
            {"kind": "render", "shader": 1, "vertex": "fullscreen", "fragment": "present",
             "bindings": [
                {"binding": 0, "buffer": 0, "type": "uniform"},
                {"binding": 1, "buffer": 2, "type": "read-only-storage"},
            ]},
        ],
    }


def pin(file):
    digest = hashlib.sha256(file.read_bytes()).hexdigest()
    return f'file = "{file.name}"\nsha256 = "{digest}"\n'


def component(name, file, bindings):
    entries = {**dict.fromkeys(WASI, "$host"), **bindings}
    text = f'\n[[component]]\nid = "{name}"\n' + pin(file) + '[component.bindings]\n'
    return text + ''.join(f'"{key}" = "{entries[key]}"\n' for key in sorted(entries))


def package(out, provider, variant, exposure):
    app = out / "filter_app.wasm"
    verify(app, {PALETTE, GPU}, APPLICATION)
    for choice in PROVIDERS:
        verify(out / f"filter_{choice}.wasm", {LOOKUP}, PALETTE)
    for name in SHADERS:
        data = json.dumps(program(name), indent=2) + "\n"
        (out / f"{name}.json").write_bytes(data.encode())
        for choice in PROVIDERS:
            (out / f"{choice}-{name}.rgba").write_bytes(expected(choice, name, exposure))
    selected = out / "program.json"
    shutil.copyfile(out / f"{variant}.json", selected)
    profile = 'version = 1\nroot = "app"\n\n[program]\n' + pin(selected)
    profile += component("app", app, {PALETTE: "palette", GPU: "$host"})
    profile += component("palette", out / f"filter_{provider}.wasm", {LOOKUP: "$host"})
    (out / "filter.loop.toml").write_bytes(profile.encode())
    tasks = out / 'loop.tasks.json'
    if not tasks.exists():
        with tasks.open('x', encoding='utf-8') as file:
            json.dump({'version': 1, 'tasks': [{'id': 'filter', 'provider': 'local:component@1',
                                               'profile': 'filter.loop.toml'}]}, file, indent=2)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "out")
    parser.add_argument("--provider", choices=PROVIDERS, default="warm")
    parser.add_argument("--shader", choices=SHADERS, default="normal")
    parser.add_argument("--exposure", type=int, default=17, help="oracle only; does not grant lookup")
    parser.add_argument("--skip-build", action="store_true", help="re-pin existing guests in --out")
    parser.add_argument("--copy-wit-from", type=Path, metavar="CONTRACTS",
                        help="refresh both vendored WIT inputs from a public contract directory")
    args = parser.parse_args()
    if not 0 <= args.exposure <= 255:
        parser.error("--exposure must be 0..255")
    if args.copy_wit_from:
        if args.skip_build:
            parser.error("cannot copy WIT without rebuilding")
        shutil.copyfile(args.copy_wit_from / "composed-filter/wit/tones.wit", ROOT / "wit/tones.wit")
        shutil.copyfile(args.copy_wit_from / "runtime/wit/runtime.wit", ROOT / "wit/deps/runtime/runtime.wit")
    args.out.mkdir(parents=True, exist_ok=True)
    if not args.skip_build:
        build(args.out)
    package(args.out, args.provider, args.shader, args.exposure)
    print(args.out / "filter.loop.toml")


if __name__ == "__main__":
    main()
