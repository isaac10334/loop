"""Check trusted local prepare.py output. This executes all four approved profiles."""
import argparse
import json
from pathlib import Path
import struct
import subprocess
import time

from prepare import ROOT  # Also selects the sibling composed-volume helpers.
from check import changes, png, require, sha


def check_motion(cut, weather, orbit, fracture):
    # A passing cloud or changing sunlight can move pixels on a fixed beach.
    # At orbital distance the lower corners must also clear the planet.
    for label, before, after in (("weather", cut, weather), ("orbit", weather, orbit),
                                 ("fracture", orbit, fracture)):
        require(changes(before, after) > 1920*1080//10, f"{label}: stalled view")
    for x in (0, 1920-128):
        start = (1920*1040 + x)*4
        strip = orbit[start:start+128*4]
        for channel in range(3):
            require(sum(strip[channel::4]) < 128*32, "orbit: expected dark space below globe")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--loop", type=Path, required=True)
    parser.add_argument("--out", type=Path, default=ROOT / "out")
    parser.add_argument("--results", type=Path, required=True)
    parser.add_argument("--reference", type=Path, required=True)
    parser.add_argument("--raw", type=Path, required=True)
    args = parser.parse_args()
    exe, out, results = args.loop.resolve(), args.out, args.results
    results.mkdir(parents=True)
    plans, reports = {}, {}
    for name in ("flight", "pages", "without-east", "without-west"):
        path = out / f"{name}.loop.toml"
        info = json.loads(subprocess.check_output([exe, "compose", path]))
        require(not info["executed"] and info["sha256"] == sha(path.read_bytes()), name)
        plans[name] = info
    (results / "plans.json").write_text(json.dumps(plans, indent=2))

    def command(name):
        return [exe, "run", out / f"{name}.loop.toml", "--headless", "--offline",
                "--approve-plan", plans[name]["sha256"], "--json"]

    def deny(label, extra, reason):
        pixels, state = results / f"{label}.rgba", results / f"{label}.bin"
        failed = subprocess.run([*command("flight"), *extra, "--rgba", pixels, "--write-state", state],
                                capture_output=True)
        require(failed.returncode and reason in failed.stderr and not pixels.exists()
                and not state.exists(), f"unexpected {label} result: {failed.stderr[:200]!r}")

    deny("wrong-owner", ["--gpu-for", "other"], b"E_GPU_GRANT")
    bad = results / "invalid.bin"
    bad.write_bytes(struct.pack("<4sIB", b"TDF1", 1440, 0))
    deny("invalid-save", ["--gpu-for", "app", "--restore-state", bad], b"invalid Tidefall checkpoint")

    def run(label, frames=1, *, plan="flight", restore=None, edit=None, capture=True, expect=None):
        page = plan == "pages"
        width, height = (128, 192) if page else (1920, 1080)
        pixels, state = results / f"{label}.rgba", results / f"{label}.bin"
        cmd = [*command(plan), "--gpu-for", "app", "--frames", str(frames), "--write-state", state]
        if capture:
            cmd += ["--rgba", pixels]
        step = 0
        cut = False
        if restore:
            source = results / f"{restore}.bin"
            _, step, cut = struct.unpack("<4sIB", source.read_bytes())
            cmd += ["--restore-state", source]
        if edit is not None:
            cmd += ["--key-at", f"{edit}:KeyE"]
        if expect:
            cmd += ["--expect-input", expect]
        start = time.monotonic()
        report = json.loads(subprocess.check_output(cmd))
        report["processSeconds"] = round(time.monotonic() - start, 3)
        reports[label] = report
        step = min(1440, step+frames-1)
        cut = cut or edit is not None or step >= 120
        require(state.read_bytes() == bytes(report["response"]) == struct.pack("<4sIB", b"TDF1", step, cut),
                f"{label}: checkpoint")
        require(report["sha256"] == plans[plan]["sha256"] and report["frames"] == frames
                and report["componentSha256"] == plans["flight"]["componentSha256"], f"{label}: pins")
        stats = report["gpu"]["stats"]
        size = 4*width*height
        require(stats["residentBytes"] == plans[plan]["gpu"]["residentBytes"]
                == 8192*4096*4 + 1024*512*4 + size + 16, f"{label}: resident bytes")
        require(stats["pipelineBuilds"] == 4 and stats["submissions"] == frames
                and stats["copyBytes"] == 0 and stats["readbackBytes"] == (size if capture else 0),
                f"{label}: unexpected GPU work")
        if edit is not None:
            trace = report["inputTrace"]
            require(trace["ticks"] == frames and trace["tickHz"] == 120 and trace["keySamples"] == 1,
                    f"{label}: schedule")
        print(label, report["gpu"]["adapter"], stats, flush=True)
        if not capture:
            return
        rgba = pixels.read_bytes()
        require(len(rgba) == size, f"{label}: truncated output")
        report["rgbaSha256"] = sha(rgba)
        if page:
            subprocess.run([args.reference.resolve(), args.raw, pixels, *(["--cut"] if cut else [])],
                           check=True)
        else:
            require(min(rgba[3::4]) == 255, f"{label}: incomplete coverage")
            png(results / f"{label}.png", width, height, rgba)
        return rgba

    original = run("original", plan="pages")
    repaired = run("repaired", 2, plan="pages", edit=1)
    require(changes(original, repaired) == 3, "expected one changed page in each band")
    require(repaired == run("rebuilt", plan="pages", restore="repaired"), "cold terrain mismatch")
    shore = run("shore")
    cut = run("cut", 121, edit=120)
    require(0 < changes(shore, cut) < 1920*1080//100, "expected local shore edit")
    weather = run("weather", 295)
    orbit = run("orbit", 591)
    fracture = run("fracture", 811)
    check_motion(cut, weather, orbit, fracture)
    for side in ("east", "west"):
        plan = f"without-{side}"
        for label, image in (("shore", shore), ("fracture", fracture)):
            key = f"{label}-{plan}"
            count = changes(image, run(key, plan=plan, restore=label))
            require(count > 1000, f"{side} did not affect {label}")
            reports[key]["changedPixels"] = count
    back = run("return", 1441, edit=120)
    require(cut == back == run("cold", restore="return"), "shore or cold return mismatch")
    require(back == run("continued", 631, restore="fracture"), "in-flight restore mismatch")
    run("uncaptured", 1441, edit=120, capture=False, expect=reports["return"]["inputTrace"]["sha256"])
    require(reports["uncaptured"]["response"] == reports["return"]["response"], "replay mismatch")
    require(len({r["gpu"]["adapter"] for r in reports.values()}) == 1, "adapter changed")
    (results / "reports.json").write_text(json.dumps(reports, indent=2))
    print("Headless evidence only. No presented frame timings.")


if __name__ == "__main__":
    main()
