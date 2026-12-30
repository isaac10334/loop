"""Build a private, disposable i386 initramfs. No assets ship with the site.

Run with Python 3.11+, bsdtar (Windows tar), Clang and ld.lld 22.1.2. First run requires
--download and an empty staging directory outside the checkout. Subsequent
runs verify and reuse that directory without network access. Package hashes
come from Debian bookworm main/binary-i386/Packages.xz and npm wanix-extras.
"""
import argparse
import hashlib
import io
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import urllib.request

DEBIAN = "https://deb.debian.org/debian/pool/main/"
PACKAGES = {
    "b/bc/dc_1.07.1-3_i386.deb": "a5f189577ef1abe2871186cb4ef535a6df8399fb1ff7ecae34df941c482284db",
    "l/linux/linux-libc-dev_6.1.176-1_i386.deb": "94b68e46c4df2da33b443c0f1f3ec74691e71ff54b053f0a6198d7b62d159c5e",
    "g/gcc-12/libgcc-s1_12.2.0-14+deb12u1_i386.deb": "56b95a550b342418f6c4765d5c9b08df2c7167134767e44f1f1bc82ced363ece",
    "g/gcc-12/libstdc++6_12.2.0-14+deb12u1_i386.deb": "a262f9ad4e4b4adcb6a2663051e36e6c117159b048ae7ce8d4af215e90de3e5e",
    "g/glibc/libc6_2.36-9+deb12u14_i386.deb": "76b12e06be66ec3fc2c1791d7d8cf34c2b828ed210e3913feeeb8edc9688f820",
    "g/glibc/libc6-dev_2.36-9+deb12u14_i386.deb": "c02c0adacabf53b8f34364940c7c4fe5aedaf921765e915742cc31ffc7a9d1ad",
    "l/lua5.4/liblua5.4-0_5.4.4-3+deb12u1_i386.deb": "0e0633ee6c4d5f259186faa3711aa647f7aff9701d758ef0233cd0a2e89d7769",
    "l/lua5.4/liblua5.4-dev_5.4.4-3+deb12u1_i386.deb": "2fd682fad0c3922c28cc5be057f795874c796bd1de866780c93aab094c9dafaa",
    "w/wabt/wabt_1.0.32-1_i386.deb": "2be09bd75c73f4794dba7577be014c43d0d017974033f35eb953ce7f872604bb",
}
WANIX = "https://registry.npmjs.org/wanix-extras/-/wanix-extras-0.4.0-rc2.tgz"
WANIX_SHA = "835ef7022ac5654ac73098ccfa340abe793c13d74fcb556eb58da4a4dd35c874"
LIBS = {
    "ld-linux.so.2": "ld-linux.so.2",
    "libc.so.6": "libc.so.6",
    "libm.so.6": "libm.so.6",
    "libgcc_s.so.1": "libgcc_s.so.1",
    "libstdc++.so.6.0.30": "libstdc++.so.6",
    "liblua5.4.so.0.0.0": "liblua5.4.so.0",
}


def fetch(folder, url, digest, download):
    path = folder / url.rsplit("/", 1)[1]
    if path.resolve() != path:
        raise ValueError(f'Redirected cache path: {path}')
    if download and not path.exists():
        with urllib.request.urlopen(url, timeout=60) as response:
            data = response.read(64 << 20)
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"Download digest mismatch: {url}")
        with path.open('xb') as output:
            output.write(data)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Incorrect package: {path}")
    return path


def unpack(folder, stage, download):
    # Keep only regular headers, startup objects and the named guest files.
    for package, digest in PACKAGES.items():
        path = fetch(stage, DEBIAN + package, digest, download)
        data = subprocess.check_output([shutil.which("bsdtar") or "tar", "-xOf", path, "data.tar.xz"])
        with tarfile.open(fileobj=io.BytesIO(data)) as archive:
            for item in archive:
                if not item.isfile():
                    continue
                name = Path(item.name)
                if item.name.startswith("./usr/include/"):
                    target = folder / name
                elif name.name in LIBS:
                    target = folder / LIBS[name.name]
                elif item.name in ("./usr/bin/wat2wasm", "./usr/bin/dc") or name.name in ("crt1.o", "crti.o", "crtn.o"):
                    target = folder / name.name
                else:
                    continue
                target.parent.mkdir(exist_ok=True, parents=True)
                target.write_bytes(archive.extractfile(item).read())
    with tarfile.open(fetch(stage, WANIX, WANIX_SHA, download)) as archive:
        with tarfile.open(fileobj=archive.extractfile("package/dist/wanix-linux.tgz")) as linux:
            (folder / "bzImage").write_bytes(linux.extractfile("./boot/bzImage").read())


def compile_init(folder):
    subprocess.run([
        "clang", "--target=i386-linux-gnu", "-march=i686", "-Os", "-Wall", "-Werror",
        "-nostdlibinc", "-isystem", "usr/include", "-isystem", "usr/include/i386-linux-gnu",
        "-c", Path(__file__).resolve().with_suffix(".c"), "-o", "init.o",
    ], cwd=folder, check=True)
    subprocess.run([
        shutil.which("ld.lld") or "ld.lld.exe", "-m", "elf_i386", "-s", "-dynamic-linker", "/lib/ld-linux.so.2",
        "-o", "init", "crt1.o", "crti.o", "init.o", "liblua5.4.so.0", "libm.so.6", "libc.so.6", "crtn.o",
    ], cwd=folder, check=True)


def pack(folder):
    # Deterministic, uncompressed newc. No external disk, filesystem or network.
    image = bytearray()

    def add(name, mode, data=b"", major=0, minor=0):
        filename = name.encode() + b"\0"
        fields = [len(image) + 1, mode, 0, 0, 1, 0, len(data), 0, 0,
                  major, minor, len(filename), 0]
        image.extend(b"070701" + b"".join(b"%08x" % n for n in fields) + filename)
        image.extend(bytes(-len(image) % 4))
        image.extend(data)
        image.extend(bytes(-len(image) % 4))

    add("dev", 0o40755)
    add("dev/console", 0o20600, major=5, minor=1)
    add("lib", 0o40755)
    for lib in LIBS.values():
        add("lib/" + lib, 0o100755, (folder / lib).read_bytes())
    for name in ("init", "wat2wasm", "dc"):
        add(name, 0o100755, (folder / name).read_bytes())
    add("TRAILER!!!", 0)
    (folder / "initrd").write_bytes(image)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("staging", type=Path)
    parser.add_argument("--download", action="store_true")
    args = parser.parse_args()
    stage = Path(tempfile.gettempdir()).resolve() / "loop-code-vm" / "image"
    if args.staging.absolute() != stage or stage.resolve() != stage:
        parser.error("Use the private loop-code-vm/image temporary directory.")
    stage.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=stage) as work:
        folder = Path(work)
        unpack(folder, stage, args.download)
        compile_init(folder)
        pack(folder)
        for filename in ("bzImage", "initrd"):
            artifact = folder / filename
            print(filename, artifact.stat().st_size, hashlib.sha256(artifact.read_bytes()).hexdigest())
            artifact.replace(stage / filename)
