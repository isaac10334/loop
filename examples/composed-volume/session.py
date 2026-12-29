"""Trusted local supervisor for reviewed Program v1 profiles. No network or guest paths."""

from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

CAMERA = "camera-keys@1"
SAVE = "logical-checkpoint@1"
REPLICA = "snapshot-replica@1"
SUPPORTED = frozenset({CAMERA, SAVE, REPLICA})


@dataclass(frozen=True)
class Snapshot:
    profile: str
    revision: int
    data: bytes


@dataclass(frozen=True)
class Program:
    path: Path
    pin: str
    offers: frozenset[str]
    lookup: tuple[str, ...] = ()

    def negotiate(self, requested, available):
        missing = set(requested) - (self.offers & SUPPORTED & available)
        if missing:
            raise ValueError(f"unsupported session options: {sorted(missing)}")
        return Session(self, frozenset(requested))


class Session:
    """One serial consumer. Only advance a replica after the guest accepts the frame."""

    def __init__(self, program, enabled):
        self.program = program
        self.enabled = enabled
        self.revision = 0

    def run(self, exe, pixels, *, frames=2, orbit=False, carve=False, save=None,
            restore=None, incoming=None, publish=False):
        p = self.program
        if orbit and CAMERA not in self.enabled:
            raise ValueError("camera disabled")
        if (save is not None or restore is not None) and SAVE not in self.enabled:
            raise ValueError("checkpoint disabled")
        if (incoming is not None or publish) and REPLICA not in self.enabled:
            raise ValueError("replica disabled")
        if incoming is not None:
            if restore is not None or publish or orbit or carve or save is not None:
                raise ValueError("replica receive requires an isolated frame")
            if incoming.profile != p.pin or incoming.revision != self.revision + 1:
                raise ValueError("wrong profile or out-of-order replica")
            if len(incoming.data) > 256 << 10:
                raise ValueError("oversized replica")
        if sha256(p.path.read_bytes()).hexdigest() != p.pin:
            raise ValueError("changed profile")
        args = [exe, "run", p.path, "--headless", "--offline", "--json",
                "--approve-plan", p.pin, "--gpu-for", "app", "--frames", str(frames),
                "--rgba", pixels]
        for value in p.lookup:
            args.extend(["--lookup", value])
        if orbit:
            args.extend(["--key-at", f"{frames-1}:ArrowRight"])
        if carve:
            args.extend(["--key-at", f"{frames-1}:Space"])
        if save is not None:
            args.extend(["--write-state", save])
        with TemporaryDirectory(dir=pixels.parent) as scratch:
            if incoming is not None:
                restore = Path(scratch) / "snapshot"
                restore.write_bytes(incoming.data)
            if restore is not None:
                args.extend(["--restore-state", restore])
            report = json.loads(subprocess.check_output(args))
        if report["sha256"] != p.pin:
            raise ValueError("wrong profile receipt")
        data = bytes(report["response"])
        if incoming is not None:
            if data != incoming.data:
                raise ValueError("replica diverged")
            self.revision = incoming.revision
        if publish:
            self.revision += 1
            return Snapshot(p.pin, self.revision, data)
