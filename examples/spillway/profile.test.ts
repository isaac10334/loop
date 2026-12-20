import { describe, expect, test } from 'bun:test';
import { importGate, parseProfile, PROFILE_BUDGET_US } from './profile.js';
import { mountTimeline } from './timeline.js';

const row = (frameId: number, inputAtUs: number, inputToPresentUs: number) => ({
  frameId,
  inputAtUs,
  inputToPresentUs,
  timing: { acquireUs: 20, encodeSubmitUs: 200, copyPngUs: 0, presentCallUs: 300 },
  work: { stepNs: 5000, validateNs: 10000, packUploadNs: 15000, gpuSceneMs: 0.1 },
});
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('frame profile data', () => {
  test('JSONL converts actual CLI units, selects first budget breach without attributing cause', () => {
    const input = [row(9, 1000, 100), row(10, 9000, Math.ceil(PROFILE_BUDGET_US)), row(11, 17000, 9000)]
      .map((x) => JSON.stringify(x))
      .join('\n');
    const profile = parseProfile(input);
    expect(profile.frames).toBe(3);
    expect(profile.events).toHaveLength(24);
    expect(profile.firstLate?.frameId).toBe(10);
    expect(profile.events[8].elapsedMs).toBe(8);
    expect(profile.events[8].id).toBe('frame-10-stage-1');
    expect(profile.firstLate?.stages.map((s) => s.ms)).toEqual([0.02, 0.2, 0, 0.3, 0.005, 0.01, 0.015, 0.1]);
    expect(
      parseProfile(JSON.stringify([row(1, 0, Math.floor(PROFILE_BUDGET_US))])).firstLate,
    ).toBeUndefined();
  });
  test('missing costs remain unavailable, and malformed or unbounded data is rejected', () => {
    const missing = row(1, 0, 9000);
    delete (missing.work as Partial<typeof missing.work>).gpuSceneMs;
    expect(parseProfile(JSON.stringify([missing])).firstLate?.stages[7].ms).toBeNull();
    for (const data of [
      [],
      [row(1, 0, -1)],
      [row(1, 10, 1), row(1, 20, 1)],
      [row(1, 10, 1), row(2, 9, 1)],
      [row(1, 0, 1), row(2, 8_000_000, 1)],
      Array(12501).fill(row(1, 0, 1)),
      [{ ...row(1, 0, 1), work: { stepNs: -1 } }],
    ]) {
      expect(() => parseProfile(JSON.stringify(data))).toThrow();
    }
    expect(() => parseProfile('{bad json}')).toThrow();
  });
  test('newer choice, edit and close invalidate delayed success and failure', async () => {
    const gate = importGate(),
      a = deferred<string>(),
      b = deferred<string>(),
      seen: string[] = [];
    const first = gate.run(
      () => a.promise,
      (x) => seen.push(x),
      () => seen.push('old error'),
    );
    const second = gate.run(
      () => b.promise,
      (x) => seen.push(x),
      () => seen.push('new error'),
    );
    b.resolve('new');
    await second;
    a.resolve('old');
    await first;
    expect(seen).toEqual(['new']);
    const c = deferred<string>();
    const edit = gate.run(
      () => c.promise,
      (x) => seen.push(x),
      () => seen.push('error'),
    );
    gate.invalidate();
    c.reject(Error('stale'));
    await edit;
    const d = deferred<string>();
    const close = gate.run(
      () => d.promise,
      (x) => seen.push(x),
      () => seen.push('error'),
    );
    gate.close();
    d.resolve('closed');
    await close;
    expect(seen).toEqual(['new']);
  });
});

// A per-test DOM-like tree and injected renderer exercise lifetime without global mocks.
class ElementStub extends EventTarget {
  textContent = '';
  value = '';
  type = '';
  tabIndex = 0;
  files: { size: number; text(): Promise<string> }[] = [];
  children: ElementStub[] = [];
  parent?: ElementStub;
  attributes = new Map<string, string>();
  append(child: ElementStub) {
    child.parent = this;
    this.children.push(child);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((item) => item !== this);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  focus() {}
}
function fixture() {
  const ids = [
    'canvas',
    '#pages',
    '#detail',
    '#status',
    '#profile-detail',
    '#duration',
    '#json',
    '#correct',
    '#undo',
  ];
  const nodes = new Map(ids.map((id) => [id, new ElementStub()]));
  const view = new EventTarget();
  const doc = { createElement: () => new ElementStub(), defaultView: view };
  const root = { ownerDocument: doc, querySelector: (id: string) => nodes.get(id) } as unknown as HTMLElement;
  return { root, nodes, view, get: (id: string) => nodes.get(id)! };
}

describe('timeline host lifecycle', () => {
  test('resize, stale import, edit, close and device loss', async () => {
    const f = fixture(),
      lost = deferred<{ message?: string }>();
    let draws = 0,
      closes = 0;
    const stop = await mountTimeline(f.root, 'trusted', async () => ({
      draw: (() => {
        draws++;
        return { changedPages: 1, descriptorBytes: 4 };
      }) as never,
      lost: lost.promise,
      close: () => {
        closes++;
      },
    }));
    expect(f.get('#pages').children).toHaveLength(64);
    expect(draws).toBe(1);
    f.view.dispatchEvent(new Event('resize'));
    expect(draws).toBe(2);
    const slow = deferred<string>(),
      file = f.get('#json');
    file.files = [{ size: 10, text: () => slow.promise }];
    file.dispatchEvent(new Event('change'));
    f.get('#duration').dispatchEvent(new Event('input'));
    slow.resolve(JSON.stringify([{ id: 'stale', stage: 0, elapsedMs: 0, durationMs: 1 }]));
    await Promise.resolve();
    await Promise.resolve();
    expect(f.get('#detail').textContent).not.toContain('stale');
    lost.resolve({});
    await Promise.resolve();
    expect(f.get('#status').textContent).toContain('lost');
    f.view.dispatchEvent(new Event('resize'));
    expect(draws).toBe(2);
    stop();
    stop();
    expect(closes).toBe(1);
    expect(f.get('#pages').children).toHaveLength(0);
    f.view.dispatchEvent(new Event('resize'));
    expect(draws).toBe(2);
    f.get('#correct').dispatchEvent(new Event('click'));
    expect(f.get('#status').textContent).toContain('lost');
  });
  test('imports publish atomically, discard stale choices and preserve data on errors and close', async () => {
    const f = fixture(),
      lost = deferred<{ message?: string }>();
    const stop = await mountTimeline(f.root, 'trusted', async () => ({
      draw: (() => ({ changedPages: 1, descriptorBytes: 4 })) as never,
      lost: lost.promise,
      close: () => {},
    }));
    const file = f.get('#json'),
      slow = deferred<string>();
    const choose = (text: () => Promise<string>) => {
      file.files = [{ size: 10, text }];
      file.dispatchEvent(new Event('change'));
    };
    const event = (id: string) => JSON.stringify([{ id, stage: 0, elapsedMs: 0, durationMs: 2 }]);
    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    choose(() => slow.promise);
    choose(async () => event('new-choice'));
    await flush();
    expect(f.get('#detail').textContent).toContain('new-choice');
    slow.resolve(event('old-choice'));
    await flush();
    expect(f.get('#detail').textContent).toContain('new-choice');
    choose(async () => '{bad');
    await flush();
    expect(f.get('#detail').textContent).toContain('new-choice');
    expect(f.get('#status').textContent).toContain('previous data retained');
    const afterSelection = deferred<string>();
    choose(() => afterSelection.promise);
    f.get('#pages').children[1].children[0].dispatchEvent(new Event('click'));
    afterSelection.resolve(event('wrong-selection'));
    await flush();
    expect(f.get('#detail').textContent).toBe('No events on this page.');
    f.get('#pages').children[0].children[0].dispatchEvent(new Event('click'));
    const afterClose = deferred<string>();
    choose(() => afterClose.promise);
    stop();
    afterClose.resolve(event('after-close'));
    await flush();
    expect(f.get('#detail').textContent).toContain('new-choice');
  });
  test('resize observer disconnects and draw errors release resources', async () => {
    const f = fixture(),
      lost = deferred<{ message?: string }>();
    let callback!: () => void,
      disconnected = 0,
      draws = 0,
      closes = 0;
    class Observer {
      constructor(fn: () => void) {
        callback = fn;
      }
      observe() {}
      disconnect() {
        disconnected++;
      }
    }
    Object.assign(f.view, { ResizeObserver: Observer });
    const stop = await mountTimeline(f.root, 'trusted', async () => ({
      draw: (() => {
        if (++draws > 1) throw Error('draw failed');
        return { changedPages: 1, descriptorBytes: 4 };
      }) as never,
      lost: lost.promise,
      close: () => {
        closes++;
      },
    }));
    callback();
    expect(f.get('#status').textContent).toContain('draw failed');
    expect(closes).toBe(1);
    f.get('#pages').children[1].children[0].dispatchEvent(new Event('click'));
    expect(f.get('#detail').textContent).toContain('Longest');
    stop();
    expect(disconnected).toBe(1);
    expect(closes).toBe(1);
  });
  test('renderer startup failure retains accessible data controls', async () => {
    const f = fixture();
    const stop = await mountTimeline(f.root, 'trusted', async () => {
      throw Error('GPU unavailable');
    });
    expect(f.get('#pages').children).toHaveLength(64);
    expect(f.get('#status').textContent).toContain('GPU unavailable');
    expect(f.get('#detail').textContent).toContain('Longest recorded event');
    stop();
  });
});
