import { h, type UiEvent, type UiNode } from "@loop-kit/ui";
import type { Example } from "./markup.js";
import { createRelay, tide } from "./relay.js";
import { createPlotter, parseDial, plot, type Dial, type Plates } from "./transform.js";

type Stream = ReturnType<typeof createRelay>;
function startRelay() {
  return {
    example: "relay" as const,
    stream: undefined as Stream | undefined,
    log: [] as ReturnType<Stream["replay"]>,
    hour: 0, status: "Neither station has access. Grant both to send the first six readings.",
    dispose() { this.stream?.dispose(); },
  };
}

const sample = '{"lobes":5,"twist":-4}';
function startPlotter(base?: Dial) {
  const plotter = createPlotter(base);
  return {
    example: "transform" as const, plotter,
    input: sample, validated: false, rejected: false,
    status: "The nine-lobe plate is active. Validate the five-lobe draft.",
    dispose: plotter.dispose,
  };
}
export type Relay = ReturnType<typeof startRelay>;
export type Transform = ReturnType<typeof startPlotter>;

function ticket({ hour, log }: Relay) {
  const event = log.find(reading => reading.hour === hour);
  return `${hour.toString().padStart(2, "0")}:00 · ${tide[hour]} cm · ${!event ? "not sent yet" : event.south ? "both received" : "South denied"}`;
}

function relayAction(state: Relay, event: UiEvent) {
  const { stream } = state;
  if (event.key === "hour") {
    state.hour = Number(event.value);
    return;
  }
  if (!stream) {
    if (event.key !== "grant") return;
    state.stream = createRelay();
    state.log = Array.from({ length: 6 }, state.stream.send);
    state.hour = 5;
    state.status = "Both stations received six readings. Revoke South, then replay the tide.";
    return;
  }
  switch (event.key) {
    case "send": {
      const reading = stream.send();
      if (!reading.hour) state.log = [];
      state.log.push(reading);
      state.hour = reading.hour;
      state.status = `${reading.cm} cm sent. ${reading.south ? "Both received it." : "North received it. South denied."}`;
      break;
    }
    case "revoke":
      stream.south.revoke();
      state.status = "South keeps its readings. Replay the tide to test new deliveries.";
      break;
    case "replay": {
      state.log = stream.replay();
      state.hour = tide.length - 1;
      const denied = state.log.filter(entry => !entry.south).length;
      state.status = denied ? `${denied} deliveries denied. South still has ${stream.south.total} readings.` : "Both stations received all twelve readings.";
      break;
    }
  }
}

function validate(state: Transform) {
  try {
    const dial = parseDial(state.input);
    const active = state.plotter.dial;
    state.validated = dial.lobes !== active.lobes || dial.twist !== active.twist;
    state.rejected = false;
    state.status = state.validated ? `Valid draft: ${dial.lobes} lobes, twist ${dial.twist}. Activate to draw it.`
      : "This pattern is already active. Change either number to draw a new one.";
  } catch (error) {
    state.validated = false;
    state.rejected = true;
    state.status = `Rejected: ${(error as Error).message} Active plate unchanged.`;
  }
}

function rollbackHint({ previous }: Plates) {
  return previous ? `Roll back for ${previous.lobes} lobes, twist ${previous.twist}.` : "Edit either number to try another.";
}

async function plotAction(state: Transform, event: UiEvent) {
  const { plotter } = state;
  switch (event.key) {
    case "dial":
    case "sample":
      state.input = event.key === "sample" ? sample : String(event.value);
      state.validated = state.rejected = false;
      state.status = "Draft changed. Validate it before activation.";
      break;
    case "malformed":
      state.input = '{"lobes":"five","twist":-4}';
      validate(state);
      break;
    case "validate":
      validate(state);
      break;
    case "activate":
      if (!state.validated) return;
      state.validated = false;
      await plotter.activate(state.input);
      state.status = `Generation ${plotter.generation} active. ${rollbackHint(plotter.plates)}`;
      break;
    case "rollback":
      if (plotter.rollback() !== undefined) {
        state.validated = state.rejected = false;
        state.input = JSON.stringify(plotter.dial);
        state.status = `Restored generation ${plotter.generation} and its input.`;
      }
      break;
  }
}

function button(key: string, text: string, disabled = false) {
  return h("button", { key, text, label: text, disabled });
}
function note(key: string, text: string) {
  return h("text", { key, text });
}

function relayControls(state: Relay): UiNode[] {
  const { stream, hour } = state;
  return [
    note("label", "Hourly feed"),
    ...(!stream ? [button("grant", "Grant both & send 6")] : [
      h("row", { key: "actions" }, button("revoke", "Revoke South", !stream.south.listening), button("replay", "Replay 12 hours")),
      button("send", "Send next hour"),
    ]),
    note("help", "Inspect a reading"),
    h("range", { key: "hour", label: "Inspect a reading by hour", min: 0, max: 11, step: 1, value: hour }),
    h("metric", { key: "reading", text: ticket(state) }),
  ];
}

function plotControls(state: Transform): UiNode[] {
  return [
    note("label", "Draft JSON"),
    h("input", { key: "dial", label: "Draft JSON", value: state.input }),
    note("help", "Integers only: lobes 3–18, twist −6 to 6."),
    h("row", { key: "samples" }, button("sample", "Load example"), button("malformed", "Try malformed")),
    h("row", { key: "actions" }, button("validate", "Validate"), button("activate", "Activate", !state.validated),
      button("rollback", "Roll back", state.plotter.generation === 1)),
  ];
}

function inspect(state: Relay | Transform) {
  if (state.example === "relay") {
    const { stream, log } = state;
    const input = `Input (cm): ${tide.join(", ")}`;
    if (!stream) return `${input}\nNo grants. No readings sent.`;
    return `${input}\nSouth grant: ${stream.south.listening ? "receive" : "revoked"}\n` +
      `Last send: ${JSON.stringify(log.at(-1))}\nSouth retains (last 12 cm values): ${stream.south.received.map(r => r.cm).join(", ")}`;
  }
  const { dial, generation } = state.plotter;
  const paths = plot(dial);
  const [x, y] = paths[15]![37]!;
  return `Active input: ${JSON.stringify(dial)}\nGeneration this visit: ${generation}\nOutput: ${paths.length} paths × ${paths[0]!.length} points\nPass 16 at 37°: [${x.toFixed(2)}, ${y.toFixed(2)}]`;
}

/** Model and semantic controls are independent of the DOM, retained graphics and downloads. */
export async function createSession(example: Example, saved?: Plates) {
  const start = example === "relay" ? startRelay : startPlotter;
  let state = start(saved?.previous ?? saved?.active);
  if (state.example === "transform" && saved) {
    state.input = JSON.stringify(saved.active);
    // Rebuild at most one real checkpoint in this visit's store, never a saved grant.
    if (saved.previous) await state.plotter.activate(state.input);
    state.status = `Restored this tab’s pattern. ${rollbackHint(saved)}`;
  }
  let expanded = false;
  let disposed = false;
  return {
    get state() { return state; },
    controls(memoryNote?: string) {
      return h("column", { key: "lab" },
        ...(state.example === "relay" ? relayControls(state) : plotControls(state)),
        h("metric", { key: "status", text: state.status }),
        h("row", { key: "tools" }, button("inspect", expanded ? "Hide details" : "Inspect I/O"), button("reset", "Reset")),
        ...(state.example === "relay" ? [note("memory", "Reset or leave the page to end this run. Each run starts without grants.")]
          : memoryNote ? [note("memory", memoryNote)] : []),
        ...(expanded ? [note("details", inspect(state))] : []),
      );
    },
    async dispatch(event: UiEvent) {
      if (disposed) return;
      if (event.key === "reset") {
        state.dispose();
        state = start();
        expanded = false;
      } else if (event.key === "inspect") expanded = !expanded;
      else if (state.example === "relay") relayAction(state, event);
      else await plotAction(state, event);
    },
    dispose() { disposed = true; state.dispose(); },
  };
}
