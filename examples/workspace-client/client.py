"""Python 3 controller for a separately started resident workspace. No automatic retries."""

import argparse
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import time


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def controller(addr, epoch):
    require(re.fullmatch(r"127\.0\.0\.1:[1-9][0-9]{0,4}", addr) and int(addr.split(":")[1]) <= 65535,
            "Expected 127.0.0.1:PORT")
    require(0 < epoch < 2**53, "Invalid epoch")
    token = os.environ["LOOP_WORKSPACE_TOKEN"]
    require(re.fullmatch("[0-9a-f]{64}", token), "Invalid owner capability")

    def call(op, *, expected_error=None, **fields):
        # Direct connection only: no ambient proxies, cookies, redirects or retry after a lost reply.
        body = json.dumps({"epoch": epoch, "op": op, **fields}).encode()
        connection = http.client.HTTPConnection(addr, timeout=6)
        try:
            connection.request("POST", "/v1", body, {"Content-Type": "application/json",
                                                       "Authorization": "Bearer " + token})
            response = connection.getresponse()
            require(response.length is not None and 0 < response.length <= 512 << 10, "Invalid reply size")
            reply = json.loads(response.read())
        finally:
            connection.close()
        if expected_error:
            require(response.status == 403 and reply == {"error": expected_error}, "Expected " + expected_error)
            return
        kind = {"plan": "plan", "list": "list"}.get(op, "job")
        require(response.status == 200 and reply.get("kind") == kind, f"{op} failed: HTTP {response.status}")
        return reply["jobs" if kind == "list" else kind]

    return call


def wait_for(call, name, status, runs=0):
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        job = call("observe", id=name)
        state = job["summary"]["status"]
        if state == status and (job.get("progress") or {}).get("runs", 0) >= runs:
            return job
        require(state in ("running", "cancelling"), f"{name}: unexpected {state}")
        time.sleep(0.1)
    raise TimeoutError(f"Observe {name} before deciding how to recover")


def exercise(args, call, inputs):
    once, watch = args.id + "-once", args.id + "-watch"
    require(not any(j["id"] in (once, watch) for j in call("list")), "IDs already claimed; observe them first")
    observer = os.environ.get("LOOP_OBSERVER_TOKEN", "")
    require(re.fullmatch("[0-9a-f]{64}", observer) and observer != os.environ["LOOP_WORKSPACE_TOKEN"],
            "Supply a separate observer capability")
    controller(args.addr, 1 if args.epoch != 1 else 2)("list", expected_error="E_RESIDENT_EPOCH")
    # Each request uses a fresh connection. The second client shares the same durable ID.
    run = dict(id=once, input=inputs[0], approval=args.approve[0])
    call("execute", **run)
    complete = wait_for(call, once, "completed")
    require(call("execute", **run) == complete, "Completed job was not retained")
    other = controller(args.addr, args.epoch)
    request = dict(id=watch, input=inputs[1], approval=args.approve[1])
    started = call("execute", **request)
    try:
        job = wait_for(call, watch, "running", 1)
        shared = other("execute", **request)
        require(started["summary"] == shared["summary"] == job["summary"], "Watch identity changed")
        other("execute", **{**request, "input": inputs[0]}, expected_error="E_RESIDENT_CONFLICT")
        print(json.dumps({"watch": watch, "runs": job["progress"]["runs"], "shared": True}), flush=True)
        # The observer process receives no controller capability. Its page sees only the read token.
        env = {k: v for k, v in os.environ.items() if k != "LOOP_WORKSPACE_TOKEN"}
        browser = subprocess.run(["node", Path(__file__).with_name("observer.mjs"), args.addr, str(args.epoch),
                                  str(args.observer_port), once, watch], env=env, check=True,
                                 stdout=subprocess.PIPE, timeout=60)
        observed = json.loads(browser.stdout)
        last = wait_for(other, watch, "running", args.runs)
    finally:
        other("cancel", id=watch)
        stopped = wait_for(call, watch, "cancelled")
    require(other("execute", **request) == stopped, "Cancelled watch was replayed")
    return {"once": once, "watch": watch, "runs": last["progress"]["runs"], "cancelled": True,
            "duplicatesRetained": True, "conflictDenied": True, "staleEpochDenied": True, "browser": observed}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("addr")
    parser.add_argument("epoch", type=int)
    parser.add_argument("--profile", default="check")
    actions = parser.add_subparsers(dest="op", required=True)
    actions.add_parser("plan")
    for op in ("observe", "cancel"):
        actions.add_parser(op).add_argument("id")
    test = actions.add_parser("exercise")
    test.add_argument("--approve", nargs=2, required=True, metavar=("ONCE", "WATCH"))
    test.add_argument("--id", required=True)
    test.add_argument("--observer-port", type=int, required=True)
    test.add_argument("--runs", type=int, default=1)
    args = parser.parse_args()
    call = controller(args.addr, args.epoch)
    if args.op in ("observe", "cancel"):
        return call(args.op, id=args.id)
    inputs = [{"profile": args.profile, "watch": watch} for watch in (False, True)]
    plans = [call("plan", input=value) for value in inputs]
    if args.op == "plan":
        return {"once": plans[0], "watch": plans[1]}
    require(re.fullmatch(r"[A-Za-z0-9_.-]{1,90}", args.id) and args.runs > 0 and 0 < args.observer_port < 65536,
            "Invalid request ID, runs or browser port")
    require(all(p["authorized"] is True for p in plans), "Operator did not authorize this graph")
    require(all(re.fullmatch(r"sha256:[0-9a-f]{64}", pin) for pin in args.approve)
            and [p["approval"] for p in plans] == args.approve, "Reviewed plans no longer match")
    return exercise(args, call, inputs)


if __name__ == "__main__":
    print(json.dumps(main()))
