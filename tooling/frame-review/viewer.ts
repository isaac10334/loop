/**
 * Standalone report shell. Replace the sole __FRAME_REPORT__ token literally with
 * JSON escaped for an HTML script element (especially <, U+2028 and U+2029).
 * PNG data URIs are generated only from the validated capture rows.
 */
export function viewer(): string {
  // Keep the token out of the returned shell except at the injection site.
  const nonce = crypto.randomUUID().replaceAll('-', '');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'">
<title>Frame review</title>
<style>
:root{color-scheme:dark;font-family:system-ui,sans-serif;background:#10151d;color:#e8edf4}*{box-sizing:border-box}body{margin:0}main{max-width:1600px;margin:auto;padding:clamp(16px,3vw,36px)}header{display:flex;justify-content:space-between;align-items:end;gap:16px;border-bottom:1px solid #344052;padding-bottom:18px}h1{font-size:clamp(1.6rem,3vw,2.5rem);letter-spacing:-.04em;margin:3px 0}h2{font-size:1rem;margin:0 0 10px}.eyebrow{color:#8bd5c6;font-size:.75rem;letter-spacing:.15em;text-transform:uppercase;font-weight:700}p{color:#bac6d5;line-height:1.5;margin:8px 0}.badge{border:1px solid #506178;border-radius:4px;padding:7px 10px;font-size:.8rem;white-space:nowrap}.summary{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;margin:22px 0}.status{color:#ffd19a}.panels{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}.panel{min-width:0;background:#19222e;border:1px solid #344052;border-radius:8px;padding:12px}.panel img,.panel canvas{display:block;width:100%;height:auto;aspect-ratio:16/9;object-fit:contain;background:#090e14}.panel a{display:inline-block;margin-top:10px;color:#8bd5c6}.meta{font-size:.85rem;color:#bac6d5}.toolbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:24px 0 12px}button{font:inherit;color:inherit;background:#253344;border:1px solid #506178;border-radius:5px;padding:8px 12px;cursor:pointer}button:focus-visible,a:focus-visible{outline:3px solid #ffd19a;outline-offset:3px}button:disabled{opacity:.45;cursor:default}.sheet{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px}.sample{text-align:left;padding:6px;min-width:0}.sample.changed span{color:#ffd19a}.sample[aria-current=true]{border-color:#8bd5c6;box-shadow:inset 0 0 0 2px #8bd5c6}.sample img{display:block;width:100%;aspect-ratio:16/9;object-fit:contain;background:#090e14;margin-bottom:5px}.sample span{display:block;overflow-wrap:anywhere;font-size:.8rem}footer{border-top:1px solid #344052;margin-top:28px;padding-top:12px;font-size:.8rem} @media(max-width:800px){.panels{grid-template-columns:1fr}header{align-items:start;flex-direction:column}}
</style></head><body><main>
<header><div><div class="eyebrow">Offline capture / diagnostic</div><h1>Frame review</h1><p>Exact sampled pairs, side by side.</p></div><div class="badge">OFFLINE REPORT</div></header>
<section aria-labelledby="selection-heading"><div class="summary"><div><h2 id="selection-heading">Selected sample</h2><p id="first-note"></p><p id="selected-meta"></p></div><p id="compare-status" class="status" role="status" aria-live="polite">Preparing report…</p></div>
<div class="panels"><article class="panel"><h2>Reference</h2><img id="reference-image" alt="Selected reference frame"><p id="reference-time" class="meta"></p><a id="reference-link">Save reference PNG</a></article><article class="panel"><h2>Candidate</h2><img id="candidate-image" alt="Selected candidate frame"><p id="candidate-time" class="meta"></p><a id="candidate-link">Save candidate PNG</a></article><article class="panel"><h2>Absolute RGB difference</h2><canvas id="difference" aria-label="Absolute RGB difference between the selected images"></canvas><p class="meta">Per-channel absolute difference; alpha is ignored. Black means matching RGB.</p></article></div></section>
<section aria-labelledby="sheet-heading"><div class="toolbar"><h2 id="sheet-heading">Reference samples</h2><button id="previous" type="button">Previous</button><button id="next" type="button">Next</button><span class="meta">Use left and right arrow keys to move between samples.</span></div><div id="contact-sheet" class="sheet" aria-label="Recorded sample contact sheet"></div></section>
<footer><p>Embedded PNGs show the sampled images. Use the original files alongside this report for pinned replay. This RGB preview ignores alpha; report.json compares all four channels.</p></footer>
</main><script nonce="${nonce}">
'use strict';
const report = __FRAME_REPORT__;
(() => {
  const $ = id => document.getElementById(id);
  const status = $('compare-status'), sheet = $('contact-sheet'), canvas = $('difference');
  const refImage = $('reference-image'), candImage = $('candidate-image');
  const refLink = $('reference-link'), candLink = $('candidate-link');
  const sourceOK = value => typeof value === 'string' && (/^data:image\\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value));
  const validId = value => Number.isSafeInteger(value) && value >= 0;
  const validTime = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const fail = message => { status.textContent = message; $('previous').disabled = true; $('next').disabled = true; };
  if (!report || report.version !== 1 || !Array.isArray(report.frames) || report.frames.length > 32 ||
      !(report.first === null || (report.first && validId(report.first.id) && typeof report.first.kind === 'string')) ||
      !report.frames.every(f => f && validId(f.id) && sourceOK(f.reference) && sourceOK(f.candidate) && validTime(f.referenceUs) && validTime(f.candidateUs)) ||
      new Set(report.frames.map(f => f.id)).size !== report.frames.length) {
    fail('Invalid report. Expected version 1 and up to 32 unique, valid sample pairs.'); return;
  }
  const frames = report.frames, first = report.first;
  $('sheet-heading').textContent = 'Reference samples · ' + frames.length + ' of ' + report.total + ' frames';
  if (!frames.length) { $('first-note').textContent = first ? 'First divergence: frame ' + first.id + ' (' + first.kind + '); no samples recorded.' : 'No samples recorded.'; fail('Nothing to compare.'); return; }
  let index = 0, generation = 0;
  if (first) {
    for (let i = 1; i < frames.length; i++) if (Math.abs(frames[i].id - first.id) < Math.abs(frames[index].id - first.id)) index = i;
    const exact = frames[index].id === first.id;
    $('first-note').textContent = 'First divergence: frame ' + first.id + ' (' + first.kind + '). ' + (exact ? 'This frame was sampled.' : 'This frame was not sampled; initially showing nearest recorded frame ' + frames[index].id + '.');
  } else $('first-note').textContent = 'No differences found in the recorded data.';
  const buttons = frames.map((frame, i) => {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'sample';
    button.setAttribute('aria-label', 'Select recorded frame ' + frame.id);
    const image = document.createElement('img'); image.alt = ''; image.loading = 'lazy'; image.src = frame.reference;
    const label = document.createElement('span'); label.textContent = 'Frame ' + frame.id;
    if (frame.changed) { button.classList.add('changed'); label.textContent += ' · Δ ' + frame.changed.toLocaleString(); button.setAttribute('aria-label', 'Select frame ' + frame.id + ', ' + frame.changed + ' changed pixels'); }
    button.append(image, label); button.addEventListener('click', () => select(i)); sheet.append(button); return button;
  });
  let pending = [];
  const load = src => new Promise((resolve, reject) => {
    const image = new Image();
    const cancel = () => { image.onload = null; image.onerror = null; image.src = ''; reject(new Error('Selection changed.')); };
    pending.push(cancel);
    image.onload = () => resolve(image); image.onerror = () => reject(new Error('PNG could not be loaded.')); image.src = src;
  });
  async function select(next) {
    index = next; const ticket = ++generation, frame = frames[index];
    pending.forEach(cancel => cancel()); pending = [];
    buttons.forEach((button, i) => button.setAttribute('aria-current', i === index ? 'true' : 'false'));
    $('previous').disabled = index === 0; $('next').disabled = index === frames.length - 1;
    $('selected-meta').textContent = 'Frame ' + frame.id + ' · sample ' + (index + 1) + ' of ' + frames.length;
    $('reference-time').textContent = 'CPU: ' + frame.referenceUs.toLocaleString() + ' µs';
    $('candidate-time').textContent = 'CPU: ' + frame.candidateUs.toLocaleString() + ' µs';
    refLink.href = frame.reference; candLink.href = frame.candidate; refLink.download='reference-'+frame.id+'.png'; candLink.download='candidate-'+frame.id+'.png';
    refImage.removeAttribute('src'); candImage.removeAttribute('src'); canvas.width = 1; canvas.height = 1;
    status.textContent = 'Loading selected pair…';
    try {
      const [reference, candidate] = await Promise.all([load(frame.reference), load(frame.candidate)]);
      if (ticket !== generation) return;
      refImage.src = frame.reference; candImage.src = frame.candidate;
      const w = reference.naturalWidth, h = reference.naturalHeight;
      if (!((w === 960 && h === 540) || (w === 1920 && h === 1080)) || candidate.naturalWidth !== w || candidate.naturalHeight !== h) throw new Error('Pair dimensions must match at 960×540 or 1920×1080.');
      canvas.width = w; canvas.height = h;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Canvas is unavailable.');
      context.drawImage(reference, 0, 0); const a = context.getImageData(0, 0, w, h);
      context.clearRect(0, 0, w, h); context.drawImage(candidate, 0, 0); const b = context.getImageData(0, 0, w, h);
      let mismatched = 0;
      for (let p = 0; p < a.data.length; p += 4) {
        const r = Math.abs(a.data[p] - b.data[p]), g = Math.abs(a.data[p + 1] - b.data[p + 1]), blue = Math.abs(a.data[p + 2] - b.data[p + 2]);
        if (r || g || blue) mismatched++;
        a.data[p] = r; a.data[p + 1] = g; a.data[p + 2] = blue; a.data[p + 3] = 255;
      }
      context.putImageData(a, 0, 0);
      status.textContent = mismatched.toLocaleString() + ' mismatched pixels of ' + (w * h).toLocaleString() + ' (RGB).';
    } catch (error) {
      if (ticket !== generation) return;
      canvas.width = 1; canvas.height = 1;
      status.textContent = error && error.name === 'SecurityError' ? 'Canvas access blocked for local PNGs. Embed the images as data:image/png;base64 URIs and reopen the report.' : 'Cannot compare this pair: ' + (error && error.message ? error.message : 'unknown error');
    }
  }
  $('previous').addEventListener('click', () => { if (index > 0) select(index - 1); });
  $('next').addEventListener('click', () => { if (index < frames.length - 1) select(index + 1); });
  document.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    if (event.key === 'ArrowLeft' && index > 0) { event.preventDefault(); select(index - 1); }
    if (event.key === 'ArrowRight' && index < frames.length - 1) { event.preventDefault(); select(index + 1); }
  });
  select(index);
})();
</script></body></html>`;
}
