# Try the same controls in a field editor

These examples use the [local workbench](../README.md). The tile inspector and the two policy components have different jobs. The inspector changes how your pointer works. A surface table changes what you see. Only the match owner can change the flow rule.

## Tune the pointer

Build the inspector from a reviewed checkout. Choose a new file outside the checkout. From the repository root:

```powershell
bun examples/workbench/spillway/bundle.ts $controls
Get-FileHash -Algorithm SHA256 $controls
```

Check that the printed digest matches. A compatible Spillway owner can load this **trusted browser module** at startup with `SPILLWAY_INSPECTOR` set to the absolute file path and `SPILLWAY_INSPECTOR_SHA256` to the expected lowercase hash. Verify the digest independently before using someone else's build. It runs with the page's authority. The digest pins the bytes, not their safety. Omit both settings for the built-in controls.

Select a tile. Override its drag action, compare it with another tile, then apply locally. Try a drag shorter than the threshold, a drag across tiles and a longer drag inside the selected tile. Only the last can ask for a change. Restore the override to return to the broader rule. An observer can experiment but cannot submit a match edit.

## Compare compiled rules

Start the [private compiler rehearsal](../../../deploy/README.md#local-compiler-rehearsal) with reviewed inputs only. In **Cloud builds**, paste [surface-v1.wat](surface-v1.wat), submit the snapshot and select its completed build. Expand **Review a finite policy**, choose **Surface** and click **Check table**. Save the table. Change the `ROTATE` constant from 1 to 2, rebuild and compare. A stale selection or edited source requires a new check. A broken build does not install anything.

Try [flow-v1.wat](flow-v1.wat) with **Flow**. The checker calls the component for every valid input and five malformed inputs. It accepts only a known table: rotate three modes by one or two, or allow flow for head differences of at least one or two. The check covers the sampled responses, not all possible component behavior. It exports the table, rule number and component digest, not code or a signature. Keep the build receipt to verify provenance.

In a compatible consumer, compare surface tables locally and restore the original. For flow, ask the owner to preview the change at the current checkpoint before coordinating a restart. A changed head requires another preview. Restoring the old rule does not undo intervening edits. Neither consumer nor a running match is required to compile and review the tables.
