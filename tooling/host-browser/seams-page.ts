import { liveReadoutChecks, viewportInputChecks, awaitedRestartChecks } from "./seam-checks";

(async () => {
  try {
    const result = {
      liveReadout120Hz: await liveReadoutChecks(document.getElementById("live-root")!),
      viewportInputLifecycle: await viewportInputChecks(document.getElementById("vp-root")!),
      awaitedRestart: await awaitedRestartChecks(document.getElementById("restart-root")!),
    };
    (globalThis as Record<string, unknown>).seamsSmokeReceipt = { result };
  } catch (error) {
    (globalThis as Record<string, unknown>).seamsSmokeReceipt = { error: String(error) };
  }
})();
