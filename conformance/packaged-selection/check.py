"""Exercise a locally packaged loop-core in a disposable, frozen Cargo consumer."""

import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import tomllib

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
REGISTRY = "registry+https://github.com/rust-lang/crates.io-index"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read(path):
    return tomllib.loads(path.read_text(encoding="utf-8"))


def vendor(archive, directory, name, version, checksum):
    # Start from the archive, never the mutable registry/src tree.
    data = archive.read_bytes()
    require(digest(data) == checksum, f"Wrong archive checksum for {name}")
    package = directory / f"{name}-{version}"
    files = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as crate:
        for member in crate:
            require(member.isfile(), f"Unexpected link or non-file in {name}")
            relative = Path(member.name).relative_to(package.name)
            require(".." not in relative.parts, f"Invalid path in {name}")
            crate.extract(member, directory, filter="data")
            files[relative.as_posix()] = digest((package / relative).read_bytes())
    identity = read(package / "Cargo.toml")["package"]
    require((identity["name"], identity["version"]) == (name, version), "Wrong crate identity")
    (package / ".cargo-checksum.json").write_text(
        json.dumps({"files": files, "package": checksum}), encoding="utf-8"
    )
    return package


def check(stage):
    require(not stage.is_relative_to(ROOT), "Set TEMP/TMPDIR outside the checkout")
    require(not subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT),
            "Run from a clean checkout of the candidate commit")
    for parent in stage.parents:
        for config in ("Cargo.toml", ".cargo/config", ".cargo/config.toml"):
            require(not (parent / config).exists(), f"Unexpected ancestor {parent / config}")

    version = read(ROOT / "crates/loop-core/Cargo.toml")["package"]["version"]
    for member in ("crates/loop-host", "crates/loop-cli", "crates/loop-replay",
                   "experiments/windows-wgpu"):
        pin = read(ROOT / member / "Cargo.toml")["dependencies"]["loop-core"]["version"]
        require(pin == "=" + version, f"Stale loop-core pin in {member}")

    channel = read(ROOT / "rust-toolchain.toml")["toolchain"]["channel"]
    env = dict(os.environ, CARGO_BUILD_JOBS="2", RUSTUP_AUTO_INSTALL="0",
               RUSTUP_TOOLCHAIN=channel)
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
    subprocess.run(["cargo", "package", "--frozen", "--no-verify", "-p", "loop-core",
                    "--target-dir", stage], cwd=ROOT, env=env, check=True)
    archive = stage / "package" / f"loop-core-{version}.crate"
    checksum = digest(archive.read_bytes())
    directory = stage / "vendor"
    core = vendor(archive, directory, "loop-core", version, checksum)
    vcs = json.loads((core / ".cargo_vcs_info.json").read_bytes())
    require(vcs["git"] == {"sha1": head} and vcs["path_in_vcs"] == "crates/loop-core",
            "Dirty or unexpected package revision")

    cache = Path(env.get("CARGO_HOME", Path.home() / ".cargo")) / "registry/cache"
    locked = {(p["name"], p["version"]): p["checksum"]
              for p in read(ROOT / "Cargo.lock")["package"] if p.get("source") == REGISTRY}
    expected = {("loop-core", version): checksum}
    for p in read(core / "Cargo.lock")["package"]:
        key = name, release = p["name"], p["version"]
        if key == ("loop-core", version) and "source" not in p:
            continue
        require(p.get("source") == REGISTRY and locked.get(key) == p["checksum"],
                f"Unexpected dependency {key}")
        source = next(cache.glob(f"index.crates.io-*/{name}-{release}.crate"), None)
        require(source is not None, f"Missing cached archive {key}")
        vendor(source, directory, name, release, p["checksum"])
        expected[key] = p["checksum"]

    app = stage / "app"
    app.mkdir()
    shutil.copyfile(HERE / "main.rs", app / "main.rs")
    manifest = app / "Cargo.toml"
    manifest.write_text(f"""[package]
name = "selection-check"
version = "0.0.0"
edition = "2024"
publish = false

[[bin]]
name = "selection-check"
path = "main.rs"

[dependencies]
loop-core = "={version}"
serde_json = "1"
""", encoding="utf-8")
    home = stage / "home"
    home.mkdir()
    (home / "config.toml").write_text(f"""[source.crates-io]
replace-with = "candidate"
[source.candidate]
directory = {json.dumps(directory.as_posix())}
""", encoding="utf-8")
    clean = {k: v for k, v in env.items() if not k.startswith(("CARGO", "RUSTC", "RUSTFLAGS"))}
    clean.update(CARGO_HOME=str(home), CARGO_BUILD_JOBS="2", CARGO_NET_OFFLINE="true")

    def cargo(*args, **kwargs):
        return subprocess.run(["cargo", *args], cwd=app, env=clean, text=True, **kwargs)

    cargo("generate-lockfile", "--offline", check=True)
    lock = app / "Cargo.lock"
    actual = {(p["name"], p["version"]): p["checksum"] for p in read(lock)["package"]
              if "source" in p}
    require(actual == expected, "Consumer lock differs from packaged dependencies")
    graph = json.loads(cargo("metadata", "--frozen", "--format-version", "1",
                             check=True, stdout=subprocess.PIPE).stdout)
    for p in graph["packages"]:
        path = Path(p["manifest_path"]).resolve()
        if path == manifest:
            continue
        package = directory / f"{p['name']}-{p['version']}"
        require(p["source"] == REGISTRY and path == package / "Cargo.toml"
                and all(Path(t["src_path"]).resolve().is_relative_to(package) for t in p["targets"]),
                f"Unexpected source for {p['id']}")

    # A different archive under the very same version must fail before compilation.
    original = lock.read_bytes()
    lock.write_bytes(original.replace(checksum.encode(), b"0" * 64))
    bad = cargo("metadata", "--frozen", "--format-version", "1", capture_output=True)
    require(bad.returncode and "checksum" in bad.stderr and "loop-core" in bad.stderr,
            f"Expected loop-core checksum rejection, got {bad.stderr}")
    lock.write_bytes(original)
    cargo("build", "--frozen", check=True)
    binary = app / "target/debug" / ("selection-check.exe" if os.name == "nt" else "selection-check")
    for mode in ("edit", "reopen"):
        subprocess.run([binary, mode], cwd=app, env=clean, check=True)
    print(f"local loop-core {version} revision={head} crate_sha256={checksum}")
    print(f"workspace_lock_sha256={digest((ROOT / 'Cargo.lock').read_bytes())} "
          f"consumer_lock_sha256={digest(original)} stale checksum refused")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="lp-") as temporary:
        check(Path(temporary).resolve())
