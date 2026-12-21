"""Run only on trusted local build.py output: this approves both GPU plans."""

import argparse
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import zlib


def require(ok, message):
    if not ok:
        raise AssertionError(message)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def png(path, width, height, rgba):
    def chunk(kind, payload):
        return (struct.pack(">I", len(payload)) + kind + payload
                + struct.pack(">I", zlib.crc32(kind + payload)))

    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    stride = 4 * width
    rows = b"".join(b"\0" + rgba[i:i+stride] for i in range(0, len(rgba), stride))
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
                     + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def changes(a, b):
    return sum(x != y for x, y in zip(memoryview(a).cast("I"), memoryview(b).cast("I"), strict=True))


def check(exe, out, results, diagnostics=False):
    results.mkdir(parents=True, exist_ok=False)
    layout = json.loads((out / "volume.json").read_bytes())
    width, height = layout["width"], layout["height"]
    size = width * height
    reports = {}

    def run(label, frames=2, keys=(), restore=None, variant="volume", profiles=out, reject=False):
        plan = profiles / f"{variant}.loop.toml"
        digest = sha(plan.read_bytes())
        pixels = results / f"{label}.rgba"
        state = results / f"{label}.vxl"
        args = [exe, "run", plan, "--approve-plan", digest, "--gpu-for", "app", "--headless",
                "--offline", "--json", "--frames", str(frames), "--rgba", pixels, "--write-state", state]
        for tick, key in keys:
            args.extend(["--key-at", f"{tick}:{key}"])
        if restore:
            args.extend(["--restore-state", results / f"{restore}.vxl"])
        if reject:
            failed = subprocess.run(args, capture_output=True)
            require(failed.returncode and b"invalid volume checkpoint" in failed.stderr
                    and not pixels.exists() and not state.exists(), "malformed checkpoint accepted")
            return
        report = json.loads(subprocess.check_output(args))
        reports[label] = report
        rgba = pixels.read_bytes()
        require(report["sha256"] == digest and report["frames"] == frames, f"{label}: wrong plan or frame count")
        require(bytes(report["response"]) == state.read_bytes(), f"{label}: reply != persisted bytes")
        require(len(rgba) == 4*size and min(rgba[3::4]) == 255, f"{label}: incomplete coverage")
        stats = report["gpu"]["stats"]
        require(stats["readbackBytes"] == len(rgba), f"{label}: expected one final readback")
        require(stats["pipelineBuilds"] == 6 and stats["submissions"] == frames, f"{label}: unexpected rebuilds or batches")
        png(results / f"{label}.png", width, height, rgba)
        report["rgbaSha256"] = sha(rgba)
        print(f'{label:14} {sha(rgba)}  {stats["writeBytes"]:4} B uploaded')
        return rgba

    partial = run("partial", 1)
    base = run("base")
    refined_changes = changes(partial, base)
    require(0 < refined_changes < size//4, "expected local refinement over coarse coverage")
    require(len(set(memoryview(base).cast("I"))) > 1000, "unexpectedly flat output")
    camera = run("orbit", 3, [(2, "ArrowRight")])
    require(changes(base, camera) > size//5, "orbit did not move the scene")
    before, after = (reports[k]["gpu"]["stats"] for k in ["base", "orbit"])
    require(after["writeBytes"] - before["writeBytes"] == 128 and after["commands"] - before["commands"] == 6,
            "camera-only frame should only upload camera + indirect reset, cull and draw")
    hidden = run("hidden", 2, [(1, "KeyH")])
    bury = [(i, "KeyQ") for i in range(28)] + [(i, "KeyD") for i in range(7)]
    buried = run("buried", 28, bury)
    require(hidden == buried and hidden != base, "shared depth must hide the buried brush")
    require(reports["hidden"]["response"] != reports["buried"]["response"], "brush did not move")

    # The two saved replicas must restore their own distinct images. Compare
    # incremental dispatches with full regeneration from the ordered edit log.
    single = run("single", 3, [(2, "Space")])
    burst = run("burst", 3, [(2, "KeyB")])
    require(base != single and single != burst and base != burst, "edit did not affect pixels")
    for label, edited, count in [("single", single, 1), ("burst", burst, 8)]:
        restarted = run(label + "-restart", restore=label)
        state = reports[label]["response"]
        require(len(state) == 16 + 8 * count, f"{label}: unexpected checkpoint size")
        require(reports[label + "-restart"]["response"] == state and edited == restarted,
                f"{label}: restart does not reproduce updated field")
    require(run("during-refine", 2, [(1, "KeyB")]) == burst, "stale slab during refinement")
    require(run("held", 4, [(2, "KeyB"), (3, "KeyB")]) == burst, "held burst repeated")
    require(reports["held"]["response"] == reports["burst"]["response"], "held stroke appended twice")
    require(run("reset", 4, [(2, "KeyR")], restore="burst") == base, "reset left stale edits")
    fill = run("filled", 3, [(2, "KeyF")], restore="burst")
    require(fill != burst and run("fill-restart", restore="filled") == fill, "fill or ordered replay failed")
    blue = run("azurite", variant="azurite")
    require(reports["base"]["componentSha256"] == reports["azurite"]["componentSha256"], "guest changed")
    require(changes(base, blue) > size//10, "material swap had no significant effect")
    require(run("again") == base, "repeat on the same adapter did not match")
    if diagnostics:
        from diagnostics import verify
        verify(out, results, run, reports, require)
    (results / "reports.json").write_text(json.dumps(reports, indent=2) + "\n", encoding="utf-8")
    print(reports["base"]["gpu"]["adapter"], f"{width}x{height}")
    print("changed pixels:", {name: changes(base, other) for name, other in [
        ("refined", partial), ("overlay", hidden), ("single", single), ("burst", burst), ("material", blue)]})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--loop", required=True, help="path to the stock executable")
    parser.add_argument("--out", required=True, type=Path, help="trusted graph directory")
    parser.add_argument("--results", required=True, type=Path, help="new output directory")
    parser.add_argument("--diagnostics", action="store_true",
                        help="also generate and approve test-only shader profiles for the default scene")
    args = parser.parse_args()
    check(args.loop, args.out.resolve(), args.results.resolve(), args.diagnostics)
