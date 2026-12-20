---
name: loop-release-inspect
description: Inspect a Loop distribution and compare its pinned bytes with the reviewed candidate without publishing.
---

# Inspect a distribution

Work read-only. Ask for the reviewed source revision, target platform, channel, version, expected SHA-256 values and independent qualification receipts. Compare the archive and extracted executable separately with `Get-FileHash -Algorithm SHA256 -LiteralPath <path>`. Do not execute a mismatched binary. For a verified Windows CLI compare `loop --version` and its actual help with the claimed commands.

Check that every receipt names the same source and artifact, the relevant trust context and the correct target. Distinguish a local override from a public registry install. Report missing checks, different bytes, partial promotion, expired approvals and rollback pins separately. A passing dry run is not publication authority. Never dispatch a workflow, sign, publish, install globally or change a channel during inspection.
