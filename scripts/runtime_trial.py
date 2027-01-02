"""Stage two trusted linked consumers and compare stock CLI copies without installation."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import struct
import subprocess
import time
import tomllib

ROOT = Path(__file__).resolve().parents[1]
ROLES = ("baseline", "candidate")
# Guest, full frame count, edit tick, key, frames needed to rebuild on restart.
APPS = {"flight": ("tidefall_resident.wasm", 1441, 120, "KeyE", 1),
        "volume": ("volume_app.wasm", 3, 2, "KeyB", 2)}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def save(path, data):
    with path.open("x", encoding="utf8") as stream:
        json.dump(data, stream, indent=2, sort_keys=True)


def inventory(folder):
    files = {}
    for path in sorted(folder.rglob("*")):
        require(not path.is_symlink() and path.resolve().is_relative_to(folder),
                f"unexpected link: {path}")
        if path.is_file():
            files[path.relative_to(folder).as_posix()] = digest(path)
    return files


def external(path):
    path = path.resolve()
    require(not path.is_relative_to(ROOT), "use a fresh path outside the checkout")
    return path


def stage(args):
    root = external(args.stage)
    root.mkdir(parents=True)
    inputs = root / "inputs"
    for app, (guest, *_) in APPS.items():
        folder = inputs / app
        folder.mkdir(parents=True)
        for name in (guest, f"{app}.json", f"{app}.loop.toml"):
            shutil.copyfile(getattr(args, app) / name, folder / name)
        profile = tomllib.loads((folder / f"{app}.loop.toml").read_text(encoding="utf8"))
        [component] = profile["component"]
        require(profile["root"] == component["id"] == "app", "unexpected import owner")
        for entry, file in ((profile["program"], f"{app}.json"), (component, guest)):
            require(entry["file"] == file and entry["sha256"] == digest(folder / file),
                    f"{app}: stale {file}")
    plans = {}
    for role in ROLES:
        exe = inputs / role / "loop.exe"
        exe.parent.mkdir()
        shutil.copy2(getattr(args, role), exe)
        version = subprocess.check_output([exe, "--version"], cwd=root, text=True).strip()
        require(role != "baseline" or version == "loop 0.3.0", "expected Loop 0.3.0 baseline")
        plans[role] = {"version": version}
        for app in APPS:
            profile = inputs / app / f"{app}.loop.toml"
            info = json.loads(subprocess.check_output([exe, "compose", profile], cwd=root))
            require(info["executed"] is False and info["sha256"] == digest(profile),
                    f"{role} {app}: inspection mismatch")
            hosts = {p["kind"]: p["planId"] for p in info["hostPlans"]}
            require(set(hosts) >= {"desktop", "headless"}, "missing host plan")
            plans[role][app] = {"component": info["componentSha256"], "hosts": hosts}
            save(inputs / role / f"{app}.inspection.json", info)
    files = inventory(inputs)
    require(files["candidate/loop.exe"] != files["baseline/loop.exe"], "identical CLI copies")
    plan = {"schema": 1, "driver": args.driver, "runner": digest(Path(__file__)),
            "relatedArtifacts": {str(path.resolve()): digest(path) for path in args.artifact},
            "files": files, "plans": plans, "routes": APPS}
    save(root / "trial.json", plan)
    print(root / "trial.json", digest(root / "trial.json"))


def approved(root, pin):
    file = root / "trial.json"
    require(digest(file) == pin, "trial digest mismatch")
    plan = json.loads(file.read_bytes())
    require(plan["schema"] == 1 and plan["runner"] == digest(Path(__file__)), "stale runner")
    require(inventory(root / "inputs") == plan["files"], "missing or changed staged bytes")
    for path, expected in plan["relatedArtifacts"].items():
        require(digest(Path(path)) == expected, f"changed related artifact: {path}")
    return plan


def schedule(frames, tick, key):
    wire = json.dumps(["loop.keys.v1", 120, frames, {tick: [key]}], separators=(",", ":"))
    return hashlib.sha256(wire.encode()).hexdigest()


def presentation(report, frames):
    view = report["presentation"]
    require(view["outputSize"] == view["surfaceSize"] == [1920, 1080]
            and view["adapter"].partition(" (")[0] == "NVIDIA GeForce RTX 3060"
            and view["targetHz"] == 120,
            "wrong adapter, cadence or physical surface")
    require(view["exit"] == "frame-limit" and view["presented"] == frames
            and view["captures"] == view["resizes"] == view["warmupFrames"] == 0
            and view["gpu"]["readbackBytes"] == 0, "incomplete or captured presentation")
    raw = report["presentIntervalsNs"]
    require(len(raw) == view["intervalUs"]["count"] == frames-1
            and all(type(ns) is int and ns >= 0 for ns in raw), "incomplete interval series")
    ordered = sorted(raw)
    ranks = {f"p{q}": ordered[(len(raw)*q+99)//100-1] for q in (95, 99)}
    require(all(view["intervalUs"][q] == ns//1000 for q, ns in ranks.items()),
            "summary disagrees with raw intervals")
    return ranks


def check_state(app, frames, state):
    if app == "flight":
        require(state == struct.pack("<4sIB", b"TDF1", frames-1, 1), "missing shore cut")
    else:
        require(len(state) == 80 and state[:4] == b"VXL1"
                and struct.unpack_from("<h", state, 14)[0] == 8, "missing bore")


def trial(args):
    root, out = external(args.stage), external(args.results)
    require(not out.is_relative_to(root), "keep results separate from staged inputs")
    plan = approved(root, args.approve)
    out.mkdir(parents=True)
    inputs = root / "inputs"
    rows = {}
    adapters = set()

    def run(role, app, label, *, restore=None, capture=False, timing=False, desktop=False):
        _, total, tick, key, rebuild = APPS[app]
        if args.mode == "smoke":
            total = tick+1
        frames = rebuild if restore else total
        kind = "desktop" if desktop else "headless"
        host = plan["plans"][role][app]
        profile = f"{app}/{app}.loop.toml"
        state, rgba = out / f"{label}.bin", out / f"{label}.rgba"
        cmd = [inputs / role / "loop.exe", "run", inputs / profile, "--offline", "--gpu-for", "app",
               "--approve-plan", plan["files"][profile], "--expect-host", host["hosts"][kind],
               "--frames", str(frames), "--write-state", state, "--json"]
        if desktop:
            cmd += ["--measure-presentation", "--target-hz", "120"]
        else:
            cmd += ["--headless"]
        if restore:
            cmd += ["--restore-state", out / f"{restore}.bin"]
        else:
            cmd += ["--key-at", f"{tick}:{key}"]
            if role == "candidate":
                cmd += ["--expect-input", schedule(frames, tick, key)]
        if capture:
            cmd += ["--rgba", rgba]
        if timing:
            cmd += ["--gpu-timing"]
        print(label, flush=True)
        start = time.monotonic_ns()
        with (out / f"{label}.json").open("xb") as stdout:
            subprocess.run(cmd, cwd=out, stdout=stdout, check=True)
        wall = time.monotonic_ns()-start
        report = json.loads((out / f"{label}.json").read_bytes())
        require(report["sha256"] == plan["files"][profile]
                and report["hostPlanId"] == host["hosts"][kind]
                and report["componentSha256"] == host["component"], f"{label}: wrong inputs")
        data = report["presentation"] if desktop else report
        if not restore and role == "candidate":
            require(data["inputTrace"]["sha256"] == schedule(frames, tick, key),
                    f"{label}: schedule mismatch")
        if timing:
            require(data.get("gpuTiming"), f"{label}: missing GPU timing report")
        if not desktop:
            require(data["frames"] == frames, f"{label}: partial run")
        gpu = data if desktop else data["gpu"]
        adapters.add(gpu["adapter"])
        stats = data["gpu"] if desktop else gpu["stats"]
        require(stats["submissions"] == frames, "unexpected submission count")
        state_bytes = state.read_bytes()
        check_state(app, total, state_bytes)
        require(bytes(data["lastResponse" if desktop else "response"]) == state_bytes,
                f"{label}: save mismatch")
        row = {"processNs": wall, "state": digest(state), "residentBytes": stats["residentBytes"]}
        if app == "flight":
            require(stats["residentBytes"] == 144609296, "unexpected Tidefall footprint")
        if capture:
            layout = json.loads((inputs / app / f"{app}.json").read_bytes())
            size = layout["width"] * layout["height"] * 4
            require(rgba.stat().st_size == stats["readbackBytes"] == size, "incomplete capture")
            row["rgba"] = digest(rgba)
        else:
            require(stats["readbackBytes"] == 0, "unexpected pixel readback")
        if desktop:
            row["intervalNs"] = presentation(report, frames)
        rows[label] = row
        return row

    if args.mode == "attend":
        reference = run("candidate", "flight", "headless")
        for label in ("cold", "warm1", "warm2", "warm3"):
            row = run("candidate", "flight", label, timing=True, desktop=True)
            require(row["state"] == reference["state"], f"{label}: replay mismatch")
        for label in ("warm1", "warm2", "warm3"):
            ranks = rows[label]["intervalNs"]
            require(ranks["p95"] <= 16700000 and ranks["p99"] <= 33300000,
                    f"{label}: interval budget exceeded")
    else:
        for app in APPS:
            base = run("baseline", app, f"{app}-baseline", capture=True)
            current = run("candidate", app, f"{app}-candidate", capture=True)
            migrate = run("candidate", app, f"{app}-migrate", restore=f"{app}-baseline", capture=True)
            rollback = run("baseline", app, f"{app}-rollback", restore=f"{app}-candidate", capture=True)
            for field in ("state", "rgba", "residentBytes"):
                require(all(item[field] == base[field] for item in (current, migrate, rollback)),
                        f"{app}: cross-version {field} mismatch")
            if args.mode == "compare":
                for repeat in range(3):
                    for role in ROLES:
                        row = run(role, app, f"{app}-{role}-{repeat}")
                        require(row["state"] == base["state"], f"{app}: replay mismatch")
                measured = run("candidate", app, f"{app}-gpu", timing=True)
                require(measured["state"] == base["state"], f"{app}: timing changed state")
    require(len(adapters) == 1, "adapter changed")
    approved(root, args.approve)
    save(out / "receipt.json", {"mode": args.mode, "trial": args.approve, "runs": rows,
                                "adapter": adapters.pop(), "releaseQualified": False})


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    modes = cli.add_subparsers(dest="mode", required=True)
    prepare = modes.add_parser("stage", help="copy and inspect trusted local files")
    prepare.add_argument("stage", type=Path)
    for name in (*ROLES, *APPS):
        prepare.add_argument("--"+name, type=Path, required=True)
    prepare.add_argument("--driver", required=True, help="operator-observed driver version")
    prepare.add_argument("--artifact", action="append", default=[], type=Path,
                         help="also pin a local SDK or provider artifact in place (repeatable)")
    for name in ("smoke", "compare", "attend"):
        mode = modes.add_parser(name, help="attend opens four Windows runs" if name == "attend" else "headless")
        mode.add_argument("stage", type=Path)
        mode.add_argument("results", type=Path)
        mode.add_argument("--approve", required=True, help="reviewed SHA-256 of trial.json")
    args = cli.parse_args()
    if args.mode == "stage":
        stage(args)
    else:
        trial(args)


if __name__ == "__main__":
    main()
