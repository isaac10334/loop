"""Exercise both approved hosts in fresh processes, preserving captures."""
import json
from pathlib import Path
import subprocess
import sys

cli, profile, pin, headless, desktop, output = sys.argv[1:]
# The adjacent packer output sets test expectations only. The CLI independently
# verifies all bytes and grants against the supplied pins.
program = json.loads(Path(profile).with_name("program.json").read_bytes())
width, height = program["width"], program["height"]
out = Path(output)
out.mkdir()
base = [cli, "run", profile, "--json", "--offline", "--approve-plan", pin,
        "--gpu-for", "renderer", "--expect-host"]


def run(name, host, frames, *args):
    command = [*base, host, "--frames", str(frames), *args]
    if host == headless:
        command.extend(["--headless", "--rgba", out / (name + ".rgba")])
    result = subprocess.run(command, check=True, stdout=subprocess.PIPE)
    (out / (name + ".json")).write_bytes(result.stdout)
    report = json.loads(result.stdout)
    if report["hostPlanId"] != host or report["sha256"] != pin:
        raise ValueError("unexpected profile or host")
    return report


def pixels(name):
    data = (out / (name + ".rgba")).read_bytes()
    if len(data) != width * height * 4:
        raise ValueError("wrong capture size")
    return data


edit = out / "edited.bin"
native = out / "native.bin"
for name, frames, expected in [("start", 1, 5680), ("move", 2, 5760),
                               ("edit", 3, 6992), ("motion", 14, 7872)]:
    args = ["--write-state", edit] if name == "edit" else []
    stats = run(name, headless, frames, *args)["gpu"]["stats"]
    print(name, stats, flush=True)
    if (stats["writeBytes"], stats["pipelineBuilds"], stats["copyBytes"],
        stats["submissions"]) != (expected, len(program["pipelines"]), 0, frames):
        raise ValueError("unexpected transfer or rebuild")

before, after = pixels("move"), pixels("edit")
if before == pixels("start") or after == pixels("motion"):
    raise ValueError("stationary view")
# Sample inside the raised block, its shadow and the reflected extension.
for x, y in [(275, 110), (365, 215), (270, 350)]:
    i = ((y * height // 360) * width + x * width // 640) * 4
    if before[i:i+3] == after[i:i+3]:
        raise ValueError(f"missing visible edit at {x}, {y}")

run("restored", headless, 1, "--restore-state", edit)
if pixels("restored") != after:
    raise ValueError("cold restore changed the edited frame")
report = run("desktop", desktop, 12, "--exercise-surface", "--restore-state", edit,
             "--write-state", native)["presentation"]
if (report["exit"] != "frame-limit" or report["resizes"] < 1
        or report["presented"] != 12 or report["gpu"]["writeBytes"] != 6560):
    raise ValueError("unexpected native restore, resize or exit")
run("roundtrip", headless, 1, "--restore-state", native)
if pixels("roundtrip") != pixels("motion"):
    raise ValueError("native round trip differs from uninterrupted replay")
print("Offline restore and resize passed. GPU timestamps unavailable.")
