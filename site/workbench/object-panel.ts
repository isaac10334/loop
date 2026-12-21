/** File-only inspection. No registry, execution, history, storage or approval hooks. */
import { openReport } from './object-report.js';

type Report = Awaited<ReturnType<typeof openReport>>;
export function objectPanel(doc: Document, signal: AbortSignal) {
  function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
    const el = doc.createElement(tag);
    el.textContent = text;
    return el;
  }
  const root = node('details');
  root.dataset.objectReview = '';
  root.className = 'market-featured';
  const label = node('label', 'Open a comparison, choices or sync report · JSON up to 256 KiB');
  const file = node('input');
  file.type = 'file'; file.accept = '.json'; label.append(file);
  const clear = node('button', 'Clear report'); clear.type = 'button';
  const actions = node('div'); actions.className = 'market-featured-actions'; actions.append(label, clear);
  const status = node('p'); status.setAttribute('role', 'status');
  const body = node('div'); body.dataset.reportBody = '';
  root.append(node('summary', 'Inspect a workspace report'),
    node('p', 'Open a saved choices report or JSON from loop workspace decisions compare or loop workspace sync-status without uploading it. Only use a page you trust.'),
    actions, status, body);

  function showChoices(report: Extract<Report, { kind: 'choices' }>) {
    const group = node('fieldset');
    group.append(node('legend', 'Select proposals to preview'));
    const boxes = report.proposals.map(proposal => {
      const label = node('label');
      const box = node('input'); box.type = 'checkbox'; box.autocomplete = 'off';
      label.append(box, node('span', proposal.object), node('code', proposal.id));
      group.append(label);
      return box;
    });
    const preview = node('div'); preview.setAttribute('aria-live', 'polite');
    const download = node('button', 'Download choice'); download.type = 'button';
    const current = () => report.options.get(boxes.reduce((mask, box, i) => box.checked ? mask | (1 << i) : mask, 0));
    let lastGood: Exclude<ReturnType<typeof current>, string>;
    function update() {
      const option = current();
      download.disabled = !option || typeof option === 'string';
      preview.replaceChildren();
      if (!option) {
        preview.append(node('p', 'No proposals selected.'));
        return;
      }
      if (typeof option === 'string') preview.append(node('p', `Blocked · ${option}`));
      else lastGood = option;
      if (!lastGood) return;
      const { mask, selection, generation, affected, bytes } = lastGood;
      preview.append(node('h3', `${download.disabled ? 'Last good preview' : 'Preview'} · mask ${mask}`),
        node('p', `Selection · ${selection}`), node('p', `Generation · ${generation}`),
        node('p', `Affected · ${affected.join(', ')}`), node('p', `${bytes} / ${report.limit} bytes`));
    }
    for (const box of boxes) box.onchange = update;
    const opened = ticket;
    download.onclick = () => {
      const option = current();
      if (signal.aborted || opened !== ticket || !option || typeof option === 'string') return;
      const { mask, selection, generation } = option;
      const choice = { format: 'loop-choice-v1', set: report.set, mask, selection, generation };
      const link = node('a'); link.download = 'choice.json';
      const url = URL.createObjectURL(new Blob([JSON.stringify(choice)], { type: 'application/json' }));
      try { link.href = url; link.click(); }
      finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
    };
    update();
    body.append(node('h3', 'Proposal choices'), node('p', `Base · ${report.base}`), node('p', `Set · ${report.set}`),
      group, preview, node('p', 'A choice records pins only. It does not approve or apply changes.'), download);
  }

  function display(report: Report) {
    status.textContent = 'Historical report · File contents are unverified. Rerun the CLI before acting.';
    if (report.kind === 'choices') return showChoices(report);
    if (report.kind === 'delivery') {
      body.append(node('h3', report.confirmed ? 'File reports all pins matched' : 'Delivery not confirmed'), node('p', `Plan · ${report.plan}`));
      const list = node('ul');
      for (const row of report.rows) {
        const item = node('li');
        item.append(node('strong', `${row.type === 'git' ? 'Git' : `Store: ${row.name}`} · ${row.status}`), node('span', row.advice));
        if (row.pin) item.append(node('code', row.pin));
        list.append(item);
      }
      body.append(list);
      return;
    }
    body.append(node('h3', `${report.changes.size} changed · ${report.affected.size} affected`),
      node('p', `From · ${report.from}`), node('p', `To · ${report.to}`));
    if (report.global.length) body.append(node('strong', `Check all objects: ${report.global.join(', ')} changed.`));
    if (!report.affected.size) return;
    const list = node('ul');
    const trace = node('div'); trace.setAttribute('aria-live', 'polite');
    const explain = (name: string) => {
      trace.replaceChildren(node('strong', `Why ${name} is affected`));
      const fields = report.changes.get(name);
      if (fields) trace.append(node('p', `Direct change: ${fields.join(', ')}`));
      else if (!report.before.has(name) && !report.after.has(name)) trace.append(node('p', 'The entire graph needs review.'));
      for (const [label, routes] of [['Before', report.before], ['After', report.after]] as const) {
        if (!routes.has(name)) continue;
        const path = [name];
        let step = name;
        while (routes.has(step)) { step = routes.get(step)!; path.push(step); }
        trace.append(node('p', `${label}: ${path.join(' → ')} (${report.changes.get(step)!.join(', ')})`));
      }
    };
    for (const name of report.affected) {
      const item = node('li');
      const button = node('button', name); button.type = 'button';
      button.onclick = () => explain(name);
      const fields = report.changes.get(name);
      item.append(button, node('span', fields ? fields.join(', ') : report.before.has(name) || report.after.has(name) ? 'Dependent' : 'Whole graph'));
      list.append(item);
    }
    body.append(node('p', 'Select an object to trace its dependencies toward a changed object.'), trace, list);
    explain(report.after.keys().next().value ?? report.before.keys().next().value ?? [...report.affected][0]!);
  }

  let ticket = 0;
  function reset(message: string) {
    ticket++; file.value = ''; body.replaceChildren(); status.textContent = message;
  }
  file.addEventListener('change', async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    reset('Reading local report…');
    const current = ticket;
    try {
      const report = await openReport(selected);
      if (!signal.aborted && current === ticket) display(report);
    } catch {
      if (!signal.aborted && current === ticket) reset('Invalid or unsupported report. Export a new comparison, choices or sync result.');
    }
  }, { signal });
  clear.addEventListener('click', () => reset('Report cleared.'), { signal });
  signal.addEventListener('abort', () => reset(''), { once: true });
  return root;
}
