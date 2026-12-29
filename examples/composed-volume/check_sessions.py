"""Run the two trusted default builds under a single relocated stock executable."""

import argparse
from dataclasses import replace
from hashlib import file_digest
from pathlib import Path
import subprocess

from check import require
from session import CAMERA, SAVE, REPLICA, Program


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def denied(action, reason):
    try:
        action()
    except ValueError as error:
        require(reason in str(error), str(error))
    else:
        raise AssertionError(f"expected denial: {reason}")


def check(args):
    exe, out = args.loop, args.results
    host = digest(exe)
    out.mkdir(parents=True, exist_ok=False)
    options = frozenset({CAMERA, SAVE, REPLICA})
    volume = Program(args.volume, args.volume_pin, options)
    image = Program(args.filter, args.filter_pin, frozenset(), ("palette:exposure=17",))
    for feature in options:
        denied(lambda: image.negotiate({feature}, options), "unsupported")
        denied(lambda: volume.negotiate(options, options - {feature}), "unsupported")
        volume.negotiate({feature}, {feature})
    denied(lambda: volume.negotiate({"camera-keys@2"}, options), "unsupported")

    unused = out / "denied.rgba"
    bare = volume.negotiate(set(), options)
    denied(lambda: bare.run(exe, unused, orbit=True), "camera disabled")
    denied(lambda: bare.run(exe, unused, publish=True), "replica disabled")
    denied(lambda: bare.run(exe, unused, save=unused), "checkpoint disabled")
    failed = subprocess.run([exe, "run", volume.path, "--headless", "--offline",
                             "--approve-plan", volume.pin, "--gpu-for", "palette", "--rgba", unused], capture_output=True)
    require(failed.returncode and b"E_GPU_GRANT" in failed.stderr and not unused.exists(),
            "wrong GPU importer must fail without output")

    writer = volume.negotiate(options, options)
    reader = volume.negotiate({REPLICA}, {REPLICA})
    disk = volume.negotiate({SAVE}, {SAVE})
    save = out / "scene.vxl"
    first = writer.run(exe, out / "a.rgba", frames=3, orbit=True, save=save, publish=True)
    require(first.data == save.read_bytes(), "published different bytes from save")
    denied(lambda: reader.run(exe, unused, incoming=replace(first, profile=image.pin)), "wrong profile")
    denied(lambda: reader.run(exe, unused, incoming=replace(first, revision=2)), "out-of-order")
    reader.run(exe, out / "b.rgba", incoming=first)
    disk.run(exe, out / "restored.rgba", restore=save)
    second = writer.run(exe, out / "edited.rgba", frames=3, restore=save, carve=True, publish=True)
    reader.run(exe, out / "updated.rgba", incoming=second)
    denied(lambda: reader.run(exe, unused, incoming=first), "out-of-order")
    require(not unused.exists(), "denied option produced output")
    require(digest(out / "a.rgba") == digest(out / "b.rgba") == digest(out / "restored.rgba"),
            "camera replica or disk restart differs")
    require(digest(out / "a.rgba") != digest(out / "edited.rgba") == digest(out / "updated.rgba"),
            "edit missing or second replica differs")

    pixels = out / "filter.rgba"
    image.negotiate(set(), options).run(exe, pixels, frames=1)
    require(pixels.read_bytes() == (image.path.parent / "warm-normal.rgba").read_bytes(),
            "filter differs from CPU reference")
    require(host == digest(exe), "host changed")
    print("stock host", host, "volume", volume.pin, "filter", image.pin)
    print("matched two revisions, save restart and filter reference")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("loop", "volume", "filter", "results"):
        parser.add_argument("--" + name, type=Path, required=True)
    for name in ("volume-pin", "filter-pin"):
        parser.add_argument("--" + name, required=True)
    check(parser.parse_args())
