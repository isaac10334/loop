#!/usr/bin/env python3
"""Check a loopback Registry against a trusted menu or a public kit over HTTPS."""

import argparse
import base64
import hashlib
import http.client
import json
import re
import socket
import sys
import threading
from contextlib import closing, suppress
from pathlib import Path

FEATURED = "/api/v1/featured"
KITS = "/api/v1/featured-kits"
KIT_LIMIT = 2 << 20
KIT_LABELS = {"name", "version", "target", "contract"}
KIT_HASHES = {"packageSha256", "manifestSha256"}
MENU_LIMIT = 2 * 1024 * 1024
TIMEOUT = 15
PINS = {"release_id", "digest", "source_sha256", "target", "license", "revision"}
LABELS = {"org_slug", "project_slug", "name", "version", "wit_world"}


class Failure(Exception):
    """Only fixed diagnostics, never input, server text or exception details."""


def require(ok, message):
    if not ok:
        raise Failure(message)


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "duplicate JSON field")
    return obj


def document(data, fields, optional=frozenset()):
    obj = json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    require(isinstance(obj, dict) and obj.keys() - optional == fields | {"schema"}
            and type(obj["schema"]) is int and obj["schema"] == 1, "expected schema 1")
    return obj


def kit_rows(rows):
    require(isinstance(rows, list) and len(rows) <= 16, "invalid kit count")
    seen = set()
    for row in rows:
        require(isinstance(row, dict) and row.keys() == KIT_LABELS | KIT_HASHES | {"sizeBytes"}
                and type(row["sizeBytes"]) is int and 1 <= row["sizeBytes"] <= KIT_LIMIT
                and all(isinstance(row[k], str) for k in KIT_LABELS | KIT_HASHES)
                and all(re.fullmatch(r"[!-~]{1,256}", row[k]) for k in KIT_LABELS)
                and all(re.fullmatch(r"[0-9a-f]{64}", row[k]) for k in KIT_HASHES), "invalid kit fields")
        require(row["packageSha256"] not in seen, "duplicate kit")
        seen.add(row["packageSha256"])
    return rows


def pinned(path, limit, digest):
    require(path.is_file() and not path.is_symlink(), 'expected a regular file')
    with path.open('rb') as f:
        data = f.read(limit + 1)
    require(len(data) <= limit and hashlib.sha256(data).hexdigest() == digest,
            'size limit exceeded or reviewed hash mismatch')
    return data


def reviewed_packages(rows, packages):
    """Read once before staging. Neither a directory listing nor the server selects files."""
    blobs = {}
    for row in kit_rows(rows):
        digest = row['packageSha256']
        raw = pinned(packages / digest, row['sizeBytes'], digest)
        require(len(raw) == row['sizeBytes'], 'wrong package size')
        package = document(raw, {'manifest', 'blobs'})
        manifest = base64.b64decode(package['manifest'], validate=True)
        require(hashlib.sha256(manifest).hexdigest() == row['manifestSha256'], 'manifest mismatch')
        data = json.loads(manifest, object_pairs_hook=unique)
        require(all(data[k] == row[k] for k in KIT_LABELS), 'kit metadata mismatch')
        pins = {pin for provider in data['providers'] for pin in provider['files'].values()}
        require(pins == package['blobs'].keys(), 'package must contain exactly the named files')
        for pin, encoded in package['blobs'].items():
            require(hashlib.sha256(base64.b64decode(encoded, validate=True)).hexdigest() == pin,
                    'file hash mismatch')
        blobs[digest] = raw
    return blobs


def check_kits(port, expected):
    listed = document(get(port, KITS), {"kits"})["kits"]
    require(kit_rows(listed) == expected, "kit listing differs from menu")
    for row in expected:
        digest = row["packageSha256"]
        raw = get(port, KITS + "/" + digest, package_size=row["sizeBytes"])
        require(len(raw) == row["sizeBytes"] and hashlib.sha256(raw).hexdigest() == digest,
                "kit package differs from pinned bytes")
        package = document(raw, {"manifest", "blobs"})
        encoded = package["manifest"]
        require(isinstance(package["blobs"], dict) and isinstance(encoded, str), "invalid kit package")
        manifest = base64.b64decode(encoded, validate=True)
        require(1 <= len(manifest) <= 1 << 20 and base64.b64encode(manifest).decode("ascii") == encoded
                and hashlib.sha256(manifest).hexdigest() == row["manifestSha256"], "invalid kit manifest pin")


def catalog(entries, menu=False):
    require(isinstance(entries, list) and len(entries) <= 16, "expected at most 16 entries")
    rows = {}
    fields = PINS | ({"source"} if menu else LABELS)
    for row in entries:
        require(isinstance(row, dict) and row.keys() == fields
                and all(isinstance(v, str) for v in row.values()), "invalid entry fields")
        rid = row["release_id"]
        require(rid not in rows and re.fullmatch(r"[0-9a-f]{32}", rid), "invalid or repeated release ID")
        require(re.fullmatch(r"[0-9a-f]{64}", row["digest"])
                and re.fullmatch(r"[0-9a-f]{40}", row["revision"]), "invalid digest or revision")
        for key in fields & (LABELS | {"target", "license"}):
            require(re.fullmatch(r"[!-~]{1,128}", row[key]), "invalid metadata label")
        if menu:
            source = row["source"].encode("utf-8")
            require(1 <= len(source) <= 65536 and b"\0" not in source
                    and hashlib.sha256(source).hexdigest() == row["source_sha256"], "invalid source pin")
        rows[rid] = row
    return rows


def expire(sock):
    # A socket inactivity timeout alone does not stop a trickling response.
    with suppress(OSError):
        sock.shutdown(socket.SHUT_RDWR)


def get(port, path, status=200, *, package_size=None):
    return fetch(http.client.HTTPConnection("127.0.0.1", port, timeout=TIMEOUT), path, status, package_size)


def fetch(connection, path, status, package_size, site=None):
    # Direct HTTP(S): no proxy, redirects, cookie jar or ambient authentication.
    headers = {"Connection": "close"}
    if site:
        headers["Origin"] = site
    with closing(connection) as conn:
        conn.connect()
        timer = threading.Timer(TIMEOUT, expire, (conn.sock,))
        timer.start()
        try:
            conn.request("GET", path, headers=headers)
            with conn.getresponse() as res:
                require(res.status == status, f"expected HTTP {status}, got {res.status}")
                require(res.getheader("Cache-Control", "").strip().lower() == "no-store", "expected no-store")
                require(res.getheader("Access-Control-Allow-Origin") == site, "unexpected CORS origin")
                require("Access-Control-Allow-Credentials" not in res.headers, "unexpected credential policy")
                limit = 4096
                if status == 200:
                    media = "application/octet-stream" if package_size else "application/json"
                    require(res.headers.get_content_type() == media, "unexpected response type")
                    limit = package_size or 768 * 1024
                body = res.read(limit + 1)
                require(len(body) <= limit, "response too large")
                if "Content-Length" in res.headers:
                    require(res.getheader("Content-Length") == str(len(body)), "invalid response length")
                require(not timer.finished.is_set(), "response deadline exceeded")
                return body
        except Failure as exc:
            raise Failure(f"GET {path}: {exc}") from None
        finally:
            timer.cancel()


def probe(port, menu, menu_sha256=None):
    require(not menu.as_posix().startswith("//") and menu.is_file(), "expected local menu file")
    with menu.open("rb") as f:
        data = f.read(MENU_LIMIT + 1)
    require(len(data) <= MENU_LIMIT, "menu too large")
    if menu_sha256 is not None:
        require(hashlib.sha256(data).hexdigest() == menu_sha256, "menu differs from reviewed digest")
    selection = document(data, {"entries"}, optional={"kits"})
    expected = catalog(selection["entries"], menu=True)
    kits = kit_rows(selection.get("kits", []))
    require(expected or kits, "expected at least one release or kit")
    for path in ("/dashboard", "/healthz", "/", "/api/v1/components", FEATURED + "?probe=1"):
        get(port, path, 404)
    absent = next(f"{i:032x}" for i in range(17) if f"{i:032x}" not in expected)
    get(port, FEATURED + "/" + absent, 404)

    listed = catalog(document(get(port, FEATURED), {"entries"})["entries"])
    require(listed.keys() == expected.keys(), "listing differs from menu")
    for rid, choice in expected.items():
        require(all(listed[rid][k] == choice[k] for k in PINS), "metadata pin mismatch")
        detail = document(get(port, FEATURED + "/" + rid), {"entry", "source", "wasm_base64"})
        require(detail["entry"] == listed[rid], "detail differs from listing")
        require(detail["source"] == choice["source"], "source differs from pinned bytes")
        wasm = base64.b64decode(detail["wasm_base64"], validate=True)
        require(len(wasm) <= 192 * 1024 and wasm.startswith(b"\0asm\x0d\0\x01\0")
                and base64.b64encode(wasm).decode("ascii") == detail["wasm_base64"]
                and hashlib.sha256(wasm).hexdigest() == choice["digest"], "invalid component or digest")
    # Omitting kits means none are approved, not that the endpoint is unchecked.
    digests = {row["packageSha256"] for row in kits}
    missing = next(f"{i:064x}" for i in range(17) if f"{i:064x}" not in digests)
    get(port, KITS + "?probe=1", 404)
    get(port, KITS + "/" + missing, 404)
    check_kits(port, kits)
    return len(expected) + len(kits)


def https_origin(value):
    match = re.fullmatch(r"https://([a-z0-9.-]{1,253})(?::([1-9][0-9]{0,4}))?", value)
    if not match or int(match[2] or 443) > 65535:
        raise ValueError
    labels = match[1].split(".")
    if (len(labels) < 2 or not labels[-1].isalpha()
            or not all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in labels)):
        raise ValueError
    return value


def public_kit(origin, digest, site):
    # The only detail path comes from the operator's pin, not the response.
    def read(path, size=None):
        conn = http.client.HTTPSConnection(origin.removeprefix("https://"), timeout=TIMEOUT)
        return fetch(conn, path, 200, size, site)

    listing = document(read(KITS), {"kits"})
    row = next((r for r in kit_rows(listing["kits"]) if r["packageSha256"] == digest), None)
    require(row is not None, "pinned package not listed")
    raw = read(KITS + "/" + digest, row["sizeBytes"])
    require(len(raw) == row["sizeBytes"] and hashlib.sha256(raw).hexdigest() == digest,
            "public kit differs from pinned bytes")


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "usage: probe-registry.py --port 1..65535 --menu FILE [--menu-sha256 HEX]\n"
                     "   or: probe-registry.py --https-origin URL --package-sha256 HEX [--site-origin URL]\n")


def main():
    parser = Parser(description=__doc__, allow_abbrev=False)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--port")
    mode.add_argument("--https-origin", type=https_origin, help="approved Registry HTTPS origin")
    parser.add_argument("--site-origin", type=https_origin, help="check exact HTTPS Marketplace Origin and CORS")
    parser.add_argument("--package-sha256", help="independently pinned public kit package digest")
    parser.add_argument("--menu", type=Path)
    parser.add_argument("--menu-sha256", help="independently reviewed SHA-256 of the exact menu bytes (lowercase hex)")
    args = parser.parse_args()
    if args.https_origin:
        if (args.menu is not None or args.menu_sha256 is not None
                or not re.fullmatch(r"[0-9a-f]{64}", args.package_sha256 or "")):
            parser.error("expected only a public kit pin")
    else:
        if args.menu is None or args.package_sha256 is not None or args.site_origin is not None:
            parser.error("expected local menu")
        if not re.fullmatch(r"[1-9][0-9]{0,4}", args.port) or int(args.port) > 65535:
            parser.error("invalid port")
        if args.menu_sha256 is not None and not re.fullmatch(r"[0-9a-f]{64}", args.menu_sha256):
            parser.error("invalid menu digest")
    try:
        if args.https_origin:
            public_kit(args.https_origin, args.package_sha256, args.site_origin)
            print("registry HTTPS probe passed: pinned kit listed and downloaded")
            return
        count = probe(int(args.port), args.menu, args.menu_sha256)
    except Failure as exc:
        sys.exit(f"registry probe failed: {exc}")
    except (OSError, http.client.HTTPException, ValueError, TypeError, RecursionError):
        sys.exit("registry probe failed: I/O error or malformed data")
    print(f"registry probe passed: {count} pinned release(s)")


if __name__ == "__main__":
    main()
