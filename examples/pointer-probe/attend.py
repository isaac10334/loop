"""Review a staged pointer probe. Only --desktop plus interactive consent can launch it."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, default=Path(__file__).with_name("loop.exe"))
    parser.add_argument("--desktop", action="store_true", help="offer an attended Windows run")
    args = parser.parse_args()
    cli = args.cli.resolve(strict=True)
    profile = Path(__file__).resolve().with_name("probe.loop.toml")
    name = "pointer-probe"
    scope = [name, profile, "--gpu-for", "app", "--pointer-for", "app"]
    if sys.platform != "win32":
        parser.error("the desktop probe requires Windows")

    with tempfile.TemporaryDirectory(prefix="loop-pointer-") as store:
        env = dict(os.environ, LOCALAPPDATA=store)

        def run(*args):
            return subprocess.run([cli, *args], env=env, check=True, stdout=subprocess.PIPE).stdout

        with cli.open("rb") as binary:
            print(cli, hashlib.file_digest(binary, "sha256").hexdigest())
        preview = json.loads(run("profile", "preview", *scope))
        print(json.dumps(preview, indent=2))
        if not args.desktop:
            return
        if not sys.stdin.isatty() or not sys.stdout.isatty():
            parser.error("review the preview in an interactive terminal")
        print("This grants the app GPU access and lets it hide and confine the pointer on click.")
        print("Turn right twice by 720 degrees, then left twice. Tab opens the menu.")
        print("Escape releases capture. Close the window to end the run and revoke access.")
        if input("Type CAPTURE to approve these exact pins and launch: ") != "CAPTURE":
            return
        run("profile", "approve", *scope, "--approve", preview["approval"])
        try:
            subprocess.run([cli, "run", "--named", name], env=env, check=True)
        finally:
            run("profile", "revoke", name)


if __name__ == "__main__":
    main()
