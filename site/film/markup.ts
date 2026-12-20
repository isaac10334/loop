/** Three scripted Windows v0.2.0 samples. Keep only public scene/input fields, never the raw receipts. */
export const frames = [
  {
    key: 'D', action: 'The camera moves right.', pixel: '#97C5A2',
    input: { held: 8, pressed: 8, dx: 15.5, dy: 0, elapsedMs: 80 },
    phaseMilli: 96, markerOffsetMilli: 0,
    stateSha256: 'aca2cb431f2956ce0cda2a947051f144460d1d5839b93ebc5f5e17e6ec316aa5',
    alt: 'A single multicolored triangle. Its green center covers the sample point.',
  },
  {
    key: 'E', action: 'The front triangle slides aside.', pixel: '#FCD154',
    input: { held: 0, pressed: 64, dx: 0, dy: 0, elapsedMs: 100 },
    phaseMilli: 96, markerOffsetMilli: 100,
    stateSha256: '32603d4255784e18e4252851f98da7f99147d9dff620718a8615ced148ce8098',
    alt: 'The multicolored triangle is now on the right. A smaller yellow triangle fills the center.',
  },
  {
    key: 'A', action: 'The camera returns. Yellow stays.', pixel: '#FCD154',
    input: { held: 2, pressed: 2, dx: -16, dy: 0, elapsedMs: 80 },
    phaseMilli: 0, markerOffsetMilli: 100,
    stateSha256: '241c6b69d4b8af92e6718a5fae25ae41e03b0b020e8a6b550bff9f95220a0775',
    alt: 'Both triangles shift slightly right. The sample point is still yellow.',
  },
] as const;

// Same ordered SceneState serialization hashed by the tagged host. The digest is not a PNG hash.
export function scene(index: number) {
  const { phaseMilli, markerOffsetMilli } = frames[index]!;
  return { tick: index + 1, phaseMilli, paused: false, speedMilli: 15, markerOffsetMilli, gain: 2, showDetails: true };
}

const source = 'https://github.com/isaac10334/loop/blob/v0.2.0';
// Only numeric and boolean fields from the fixed take. Keep copyable bytes exact, even on narrow screens.
const fields = (data: typeof frames[number]['input'] | ReturnType<typeof scene>) =>
  JSON.stringify(data).replaceAll(',', ',<wbr>');

/** Static first frame, with the entire take and its evidence available without scripting. */
export function filmMarkup(root = '../../'): string {
  const still = (index: number) => `${root}film/${index}.png`;
  return `<figure data-film>
    <div class="film-deck">
      <div aria-live="polite" aria-atomic="true">${frames.map((f, i) => `
        <div data-film-still${i ? ' hidden' : ''}>
          <div class="film-gate">
            <img width="960" height="540"${root === './' ? ' loading="lazy"' : ''} src="${still(i)}" alt="${f.alt}">
            <span class="film-sample" role="img" aria-label="Center pixel ${f.pixel}">
              <svg aria-hidden="true" width="14" height="14"><rect width="14" height="14" fill="${f.pixel}"/></svg>${f.pixel}
            </span>
          </div>
          <div class="film-note"><b>Tick ${i + 1} · ${f.key}</b> ${f.action}</div>
        </div>`).join('')}
      </div>
      <div class="film-slider"></div>
      <div class="film-links">${frames.map((f, i) => `<a href="${still(i)}">Tick ${i + 1} · ${f.key}</a>`).join('')}</div>
    </div>
    <details>
      <summary>Inspect the input and state</summary>
      <div class="film-proof">${frames.map((f, i) => `
        <div data-film-proof>
          <a href="${still(i)}">Tick ${i + 1} · Full frame</a> · Pixel (480, 270) ${f.pixel}
          <strong>Scripted input</strong><code>${fields(f.input)}</code>
          <strong>Scene after the input</strong><code>${fields(scene(i))}</code>
          <strong>State SHA-256</strong><code>${f.stateSha256}</code>
        </div>`).join('')}
        Headless replay matched the state and the original PNG at all three ticks. These copies use lossless compression.
        <a href="${source}/crates/loop-cli/src/game_host/interaction.rs#L453-L481">Replay checks</a>
      </div>
    </details>
    <figcaption>Watch the center pixel at E. Loop Kit 0.2.0 recorded these three frames of the <a href="${source}/tests/fixtures/authored-game/lib.rs#L88-L153">Rust example</a> on Windows. The browser shows cropped stills, not a live render.</figcaption>
  </figure>`;
}
