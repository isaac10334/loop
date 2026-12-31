"""Compare trusted build.py output on both stock targets. Approves local GPU execution."""
import argparse
import json
from pathlib import Path
import subprocess

from check import png, require, sha


def compare(exe, out, results):
    results.mkdir(parents=True, exist_ok=False)
    plan = out / "volume.loop.toml"
    reviewed = json.loads(subprocess.check_output([exe, "compose", plan]))
    headless, desktop = [p["planId"] for p in reviewed["hostPlans"]]
    require(headless != desktop, "target approvals must differ")
    layout = json.loads((out / "volume.json").read_bytes())
    width, height = layout["width"], layout["height"]
    common = [exe, "run", plan, "--offline", "--json", "--approve-plan", sha(plan.read_bytes()),
              "--gpu-for", "app", "--expect-host"]

    def deny(code, *args):
        result = subprocess.run([*common, *args], capture_output=True)
        require(result.returncode and code.encode() in result.stderr + result.stdout, code)

    deny("E_INPUT_SCHEDULE", desktop, "--key-at", "0:Space")
    deny("E_PLAN_CHANGED", headless, "--frames", "1", "--key-at", "0:Space")
    deny("E_PLAN_CHANGED", desktop, "--frames", "1", "--key-at", "0:Space", "--headless")
    deny("E_INPUT_TRACE", desktop, "--frames", "1", "--key", "Space", "--expect-input", "0"*64)

    def run(label, *args):
        state = results / (label + ".vxl")
        raw = subprocess.check_output([*common, *args, "--write-state", state])
        (results / (label + ".json")).write_bytes(raw)
        report = json.loads(raw)
        require(report["hostPlanId"] == args[0] and report["componentSha256"] == reviewed["componentSha256"],
                "wrong host or component")
        return report, state.read_bytes()

    # Hold orbit across the rebase, fire one burst across two samples, release both.
    keys = [(i, "ArrowRight") for i in range(2, 9)] + [(7, "KeyB"), (8, "KeyB")]
    for ticks, samples, presses, releases in [(8, 7, 2, 0), (10, 9, 2, 2)]:
        args = ["--frames", str(ticks)]
        for tick, key in keys:
            if tick < ticks:
                args.extend(["--key-at", f"{tick}:{key}"])
        label = f"tick-{ticks-1}"
        pixels = results / (label + ".rgba")
        off, checkpoint = run(label, headless, *args, "--headless", "--rgba", pixels)
        trace = off["inputTrace"]
        rows = {}
        for tick, key in keys:
            if tick < ticks:
                rows.setdefault(tick, []).append(key)
        pin = sha(json.dumps(["loop.keys.v1", 120, ticks, rows], separators=(",", ":")).encode())
        require(trace == dict(sha256=pin, tickHz=120, ticks=ticks, keySamples=samples,
                              presses=presses, releases=releases), "wrong edge counts")
        native, saved = run(label + "-desktop", desktop, *args, "--expect-input", trace["sha256"],
                            "--capture-every", str(ticks), "--target-hz", "60")
        view = native["presentation"]
        require(view["exit"] == "frame-limit" and view["presented"] == ticks and
                view["inputEvents"] == 0 and view["inputTrace"] == trace, "input divergence")
        require(saved == checkpoint, "checkpoint divergence")
        require(checkpoint[14:16] == b"\x08\x00", "held burst must append exactly eight strokes")
        require(checkpoint[4:6] == bytes([22 if ticks == 8 else 24, 0]), "camera divergence")
        rgba = pixels.read_bytes()
        require(view["outputSize"] == [width, height] and len(rgba) == width*height*4 and
                view["captures"] == 1 and view["lastCaptureSha256"] == sha(rgba), "frame divergence")
        png(results / (label + ".png"), width, height, rgba)
        print(label, trace, sha(checkpoint), sha(rgba))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--loop", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--results", type=Path, required=True)
    args = parser.parse_args()
    compare(args.loop, args.out.resolve(), args.results.resolve())
