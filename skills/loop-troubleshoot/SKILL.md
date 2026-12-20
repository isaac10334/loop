---
name: loop-troubleshoot
description: Diagnose Loop task, toolchain, config and Component failures without widening authority.
---

# Explain a failed check

Record `loop --version`, the selected root, arguments, exit status and first diagnostic. Remove secrets before sharing output. Start with `loop task list --json` and `loop task plan <id> --json`. Do not run a suggested command until its effects are reviewed.

- Missing binding: check the explicit root and literal manifest. Config presence is not consent to evaluate it.
- Stale plan or grant: show the changed input and re-plan. Inspect `loop trust inspect --root .` for remembered config scopes. Never silently renew them.
- Offline miss: identify the pin and missing cache. Request separate preparation, not an online retry.
- `E_DAG_TASK_FAILED`: identify the task, failing file and observed versus expected result. Propose a minimal source correction. Repeat that check with fresh execution; an old output or receipt is not proof that new tests ran.
- Digest mismatch: keep the last reviewed executable. Do not run the changed file, disable verification or clear unrelated caches.
