import { programSource } from "./source.js" with { type: "macro" };

const relay = programSource("relay");
const transform = programSource("transform");

export type Example = "relay" | "transform";

// The downloadable programs use the same source files as the live examples.
export const programs = {
  relay: `${relay}
const stream = createRelay();
for (let hour = 0; hour < 6; hour++) stream.send();
stream.south.revoke();
console.table(stream.replay());
console.log(stream.north.total, stream.south.total); // 18 6
stream.dispose();`,
  transform: `${transform}
const press = createPlotter();
await press.activate('{"lobes":5,"twist":-4}');
console.log(press.generation, plot(press.dial).length); // 2 32
try { await press.activate('{"lobes":"five","twist":-4}'); }
catch (error) { console.log(String(error)); }
console.log(press.rollback()); // 1
press.dispose();`,
};

const copy = {
  relay: {
    title: "Tide relay",
    lead: "Give two stations access to a simulated tide gauge. Revoke South, then replay the tide. Which readings can South keep?",
    sample: "Hourly heights (cm): 39, 52, 81, 126, 162, 183, 167, 134, 96, 59, 36, 31.",
    expected: "Grant both stations access and send six readings. Replaying all twelve after revoking South brings North to 18. South keeps its first six and receives no more.",
    boundary: "The host checks each subscriber’s Loop grant before every delivery. This local stream uses a synthetic tide. Revocation can’t erase copies already delivered.",
  },
  transform: {
    title: "Rosette plotter",
    lead: "Change the number of lobes or reverse the twist. Validate your draft, then activate it to trace 32 passes of the pen.",
    sample: 'JSON input: {"lobes":5,"twist":-4}',
    expected: "The second generation draws five lobes in 32 passes. A string in place of the number 5 fails validation. Roll back to restore the original nine lobes.",
    boundary: "You edit JSON, not code. The host draws the coordinates returned by a typed function. Loop checkpoints hold the active settings. Rollback can’t change a file you already saved.",
  },
};

function escapeCode(source: string) {
  return source.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function labMarkup(example: Example, root = '../'): string {
  const { title, lead, sample, expected, boundary } = copy[example];
  return `<section class="loop-lab" data-lab="${example}">
    <div class="lab-intro"><h2>${title}</h2><p>${lead}</p></div>
    <div class="lab-bench">
      <div class="lab-art"></div>
      <div class="lab-controls"><p>${sample}</p><p>${expected}</p><p>Enable JavaScript to try it here, or run the source below.</p></div>
    </div>
    <div class="lab-links"><a href="${root}marketplace/?example=${example}">View in Marketplace</a>
      <a hidden data-lab-save download="rosette.svg">Save SVG</a></div>
    <details class="lab-source"><summary>TypeScript source &amp; local run</summary>
      <p>${boundary}</p>
      <p>The page uses Loop UI and its browser renderer. This is local TypeScript, with no Wasm build or registry call. To run the same logic without graphics, save the source as <code>${example}.ts</code> in an empty folder. With Bun installed, run:</p>
      <pre><code>bun add @loop-kit/host@0.1.2\nbun ${example}.ts</code></pre>
      <p>${expected}</p>
      <a hidden data-lab-file download="${example}.ts">Download ${example}.ts</a>
      <pre tabindex="0" aria-label="${title} source"><code>${escapeCode(programs[example])}</code></pre>
    </details>
  </section>`;
}
