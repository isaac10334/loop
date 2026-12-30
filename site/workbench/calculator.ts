export const examples = {
  wat: `(module
  (func (export "transform") (param $x i32) (result i32)
    (i32.add
      (i32.mul (local.get $x) (i32.const 2))
      (i32.const 1))))`,
  dc: '2 * 1 +',
  lua: `function transform(x)
  return x * 2 + 1
end`,
  js: `function transform(x) {
  return (x * 2 + 1) | 0;
}`,
  ts: `function transform(x: number): number {
  return (x * 2 + 1) | 0;
}`,
};
export type Language = keyof typeof examples;
export const sampleTests = '-3 → -5\n0 → 1\n4 → 9\n20 → 41';

export function vectors(text: string) {
  const lines = text.trimEnd().split('\n');
  if (lines.length > 64) throw Error('Use up to 64 test cases.');
  return lines.map((line, i) => {
    const match = /^\s*(-?\d+)\s*(?:→|->)\s*(-?\d+)\s*$/.exec(line);
    if (!match || match.slice(1).some(n => Number(n) !== (Number(n) | 0))) {
      throw Error(`tests.txt line ${i + 1} — use two signed 32-bit integers, like 4 -> 9.`);
    }
    return { input: Number(match[1]), expected: Number(match[2]) };
  });
}

export type Result = { outputs: number[], core?: Uint8Array, component?: Uint8Array,
  listing?: string, contract?: string, tool: string };
export type Request = { language: Language, source: string, inputs: number[], vm?: boolean, core?: Uint8Array };

// Keep only the trusted parser warm. Every invocation owns its evaluation state.
export class Runner {
  constructor(private readonly paths: string[]) {}

  private worker?: Worker;
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private engine?: string;
  private validator?: Runner;

  stop() {
    ++this.generation;
    clearTimeout(this.timer);
    this.worker?.terminate();
    this.worker = undefined;
    this.timer = undefined;
    this.validator?.stop();
    this.validator = undefined;
  }

  run(request: Request, finish: (result: Result | Error) => void) {
    const engine = request.vm ? 'vm/worker' : request.language === 'wat' ? 'assemble' : 'preview';
    if (engine !== this.engine || this.timer !== undefined) this.stop();
    this.engine = engine;
    const id = ++this.generation;
    const limit = request.vm ? 60000 : 5000;
    const deadline = performance.now() + limit;
    const expired = () => Error('Time limit reached. Simplify the function and retry.');
    const settle = (value: Result | Error) => {
      if (this.generation !== id) return;
      if (performance.now() >= deadline) value = expired();
      ++this.generation;
      clearTimeout(this.timer);
      this.timer = undefined;
      if (value instanceof Error || engine !== 'preview') this.stop();
      finish(value);
    };
    try {
      const suffix = engine === 'vm/worker' ? '/vm-host.js' : '/' + engine + '.js';
      const path = this.paths.find(name => name.endsWith(suffix));
      if (!path) throw Error('Missing tool. Reload the editor.');
      const worker = this.worker ??= new Worker('./' + path, { type: 'module' });
      worker.onerror = () => settle(Error('Tool unavailable. Reconnect and prepare offline tools again.'));
      worker.onmessage = ({ data }) => {
        if (data.id !== id || id !== this.generation) return;
        if (performance.now() >= deadline) return settle(expired());
        if (data.error) return settle(Error(data.error));
        if (request.vm && request.language === 'wat') {
          if (!(data.result?.core instanceof Uint8Array)) return settle(Error("Missing VM output."));
          worker.terminate();
          this.validator = new Runner(this.paths);
          this.validator.run({ ...request, vm: false, core: data.result.core }, result => {
            if (!(result instanceof Error)) result.tool = data.result.tool + ' + ' + result.tool;
            settle(result);
          });
        } else settle(data.result);
      };
      this.timer = setTimeout(() => settle(expired()), limit);
      worker.postMessage({ id, request });
    } catch (error) { settle(Error(String(error))); }
  }
}
