# Observe a resident workspace from Chrome

Use this example with a separately started, trusted local [workspace service](../../crates/loop-cli/src/workspace.rs). Neither client loads a Loop library or starts a CLI. Python 3 uses the [resident HTTP contract](../../crates/loop-host/src/resident/transport.rs) directly. Node opens an isolated Chrome page to make independent, cross-origin requests.

The operator must allow one-shot and watch runs for the `check` profile, authorize the graph and set the browser origin to `http://127.0.0.1:31111` (or another unused loopback port). Use `addr` and `epoch` from the server's startup reply. Pass the same two **different, ephemeral** 32-byte lowercase hex tokens through `LOOP_WORKSPACE_TOKEN` and `LOOP_OBSERVER_TOKEN` in the client environment. Keep tokens out of URLs, files and command arguments. Use an existing Playwright install; `PLAYWRIGHT_MODULE` can point at its Node entry and `CHROME_EXECUTABLE` can select an existing Chrome binary.

```sh
python client.py 127.0.0.1:42001 1 plan
# Review both graphs, tools, inputs and watch permissions. Supply each plan's approval.
python client.py 127.0.0.1:42001 1 exercise --id review-1 --observer-port 31111 --approve ONCE_PIN WATCH_PIN
```

Use a fresh public ID prefix for a **new** exercise. The controller waits for the one-shot job to complete, joins the same watch over another connection, checks duplicate and conflicting submissions, then cancels and checks the retained outcome. Chrome receives only the observer token. It checks job metadata, absence of progress, results and digests, and denial of plan, execution and cancellation.

Add `--runs 2` and change a declared input after the first progress line to check a rebuild. Use only a disposable, trusted workspace: a watch approves future content of those inputs. Cancellation cannot undo completed work. A lost connection does not cancel a job. Inspect `python client.py 127.0.0.1:42001 1 observe review-1-watch` or use `cancel` with that ID. Never retry uncertain work with a fresh ID.
