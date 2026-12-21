#!/usr/bin/env python3
"""Check a running loop-registry-read on 127.0.0.1 against a trusted local menu."""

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


def document(data, fields):
    obj = json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    require(isinstance(obj, dict) and obj.keys() == fields | {"schema"}
            and type(obj["schema"]) is int and obj["schema"] == 1, "expected schema 1")
    return obj


def catalog(data, menu=False):
    entries = document(data, {"entries"})["entries"]
    require(isinstance(entries, list) and 1 <= len(entries) <= 16, "expected 1-16 entries")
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


def get(port, path, status=200):
    # Direct HTTP: no proxy, redirects, cookie jar or ambient authentication.
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=TIMEOUT)) as conn:
        conn.connect()
        timer = threading.Timer(TIMEOUT, expire, (conn.sock,))
        timer.start()
        try:
            conn.request("GET", path, headers={"Connection": "close"})
            with conn.getresponse() as res:
                require(res.status == status, f"expected HTTP {status}, got {res.status}")
                require(res.getheader("Cache-Control", "").strip().lower() == "no-store", "expected no-store")
                require("Access-Control-Allow-Origin" not in res.headers, "unexpected ambient CORS")
                if status == 200:
                    require(res.headers.get_content_type() == "application/json", "expected JSON")
                limit = 768 * 1024 if status == 200 else 4096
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


def probe(port, menu):
    require(not menu.as_posix().startswith("//") and menu.is_file(), "expected local menu file")
    with menu.open("rb") as f:
        data = f.read(MENU_LIMIT + 1)
    require(len(data) <= MENU_LIMIT, "menu too large")
    expected = catalog(data, menu=True)
    for path in ("/dashboard", "/healthz", "/", "/api/v1/components", FEATURED + "?probe=1"):
        get(port, path, 404)
    absent = next(f"{i:032x}" for i in range(17) if f"{i:032x}" not in expected)
    get(port, FEATURED + "/" + absent, 404)

    listed = catalog(get(port, FEATURED))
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
    return len(expected)


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, "usage: probe-registry.py --port 1..65535 --menu FILE\n")


def main():
    parser = Parser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--port", required=True)
    parser.add_argument("--menu", type=Path, required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[1-9][0-9]{0,4}", args.port) or int(args.port) > 65535:
        parser.error("invalid port")
    try:
        count = probe(int(args.port), args.menu)
    except Failure as exc:
        sys.exit(f"registry probe failed: {exc}")
    except (OSError, http.client.HTTPException, ValueError, TypeError, RecursionError):
        sys.exit("registry probe failed: I/O error or malformed data")
    print(f"registry probe passed: {count} pinned release(s)")


if __name__ == "__main__":
    main()
