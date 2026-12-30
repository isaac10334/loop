// An abort is advisory. Only the current attempt may publish a diagnostic or export.
export function builds(acquire) {
  let current;
  function cancel() {
    const previous = current;
    current = undefined;
    previous?.abort();
  }
  async function run(draft, compiling) {
    cancel();
    const attempt = current = new AbortController();
    const { signal } = attempt;
    let lease;
    try {
      lease = await acquire();
      if (signal.aborted) return;
      const result = await lease.build(draft, {
        signal,
        onCompiling() { if (!signal.aborted) compiling(); },
      });
      if (!signal.aborted) return { ...result, bindings: lease.bindings };
    } catch (error) {
      if (!signal.aborted) return { error: String(error) };
    } finally {
      if (current === attempt) current = undefined;
      lease?.dispose();
    }
  }
  return { run, cancel };
}
