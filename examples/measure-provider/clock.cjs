const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { chromium } = require(process.env.PLAYWRIGHT_CORE || "playwright-core");

// Evaluated in AudioWorkletGlobalScope. Only the recorder touches shared memory.
function install() {
  class Probe extends AudioWorkletProcessor {
    static get parameterDescriptors() {
      return [{ name: "level", defaultValue: 1, automationRate: "a-rate" }];
    }
    constructor(options) {
      super();
      Object.assign(this, options.processorOptions);
      this.next = 0;
    }
    process(inputs, outputs, { level }) {
      const input = inputs[0][0], out = outputs[0][0];
      const offset = currentFrame - this.base;
      if (offset < 0) return true;
      if (offset >= this.frames) return false;
      if (offset !== this.next || out.length !== 128) return false;
      this.next += out.length;
      const block = offset / 128;

      for (let i = 0; i < out.length; i++) {
        out[i] = input ? input[i] * level[level.length === 1 ? 0 : i] : 0;
        if (this.samples) this.samples[offset + i] = out[i];
      }
      if (this.log) {
        this.log[2 + block] = Atomics.load(this.log, 0);
        Atomics.store(this.log, 1, block + 1);
      }
      return true;
    }
  }
  registerProcessor("probe", Probe);
}

async function measure({ rate, builtin, live, loss, transitions, moduleSource }) {
  const frames = 128 * 1024;
  const blob = source => URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const context = live
    ? new AudioContext({ sampleRate: rate, sinkId: { type: "none" } })
    : new OfflineAudioContext(1, frames, rate);
  const log = new Int32Array(new SharedArrayBuffer(1026 * 4));
  const samples = new Float32Array(new SharedArrayBuffer(frames * 4));
  const url = blob(moduleSource);
  const timer = blob(`onmessage = ({data}) => {
    const start = performance.now();
    while (Atomics.load(data, 1) < 1024 && performance.now() - start < 15000)
      Atomics.store(data, 0, Math.round((performance.now() - start) * 1000));
  }`);
  let worker;
  try {
    if (live) {
      if (context.sinkId?.type !== "none") throw Error("silent sink required");
      await context.suspend();
    }
    if (context.sampleRate !== rate) throw Error("rate changed");
    await context.audioWorklet.addModule(url);
    const base = Math.round(context.currentTime * rate) + (live ? 4096 : 0);
    const source = context.createBufferSource();
    source.buffer = context.createBuffer(1, frames, rate);
    source.buffer.getChannelData(0).fill(1);
    const gain = context.createGain();
    const probe = new AudioWorkletNode(context, "probe", {
      outputChannelCount: [1],
      processorOptions: { base, frames, ...(live ? { log, samples } : {}) }
    });
    let failed = false;
    probe.onprocessorerror = () => { failed = true; };
    source.connect(gain).connect(probe).connect(context.destination);
    const param = builtin ? gain.gain : probe.parameters.get("level");
    const time = frame => (base + frame) / rate;
    source.start(time(129));
    source.stop(time(130951));
    for (const [frame, value] of transitions.slice(2, -1))
      param.setValueAtTime(value, time(frame));

    const stats = {};
    if (live) {
      worker = new Worker(timer);
      worker.postMessage(log);
      const deadline = performance.now() + 12000;
      async function waitFor(index, value) {
        while (Atomics.load(log, index) < value) {
          if (failed || performance.now() > deadline) throw Error("stalled probe");
          await delay(2);
        }
      }
      await waitFor(0, 1);
      await context.resume();
      if (loss) {
        await waitFor(1, 32);
        await context.close();
        const stopped = Atomics.load(log, 1);
        await delay(80);
        probe.port.close();
        if (stopped >= 480 || stopped !== Atomics.load(log, 1) || context.state !== "closed")
          throw Error("loss simulation failed");
        return { forcedCloseAtBlock: stopped };
      }
      await waitFor(1, 480);
      await context.suspend();
      const split = Atomics.load(log, 1), paused = context.currentTime;
      await delay(80);
      if (split >= 1000 || paused !== context.currentTime || split !== Atomics.load(log, 1))
        throw Error("clock moved or pause too late");
      await context.resume();
      await waitFor(1, 1024);
      if (performance.now() > deadline) throw Error("timing window expired");
      const period = 128e6 / rate, gaps = [];
      let drift = 0, misses = 0;
      for (const [first, end] of [[0, split], [split, 1024]]) {
        for (let i = first + 1; i < end; i++) {
          gaps.push(log[i+2] - log[i+1]);
          if (log[i+2] - log[first+2] > (i-first+1)*period) misses++;
        }
        drift += log[end+1] - log[first+2] - (end-first-1)*period;
      }
      gaps.sort((a,b) => a-b);
      Object.assign(stats, { split, misses, gap999: gaps.at(-2), max: gaps.at(-1),
        overPeriod: gaps.filter(g => g > period).length, driftUs: Math.round(drift) });
    } else {
      samples.set((await context.startRendering()).getChannelData(0));
    }
    source.disconnect();
    gain.disconnect();
    probe.disconnect();
    probe.port.close();
    if (live) {
      await context.close();
      const stopped = context.currentTime;
      await delay(30);
      const refused = await context.resume().then(() => false, e => e.name === "InvalidStateError");
      if (!refused || stopped !== context.currentTime || context.state !== "closed")
        throw Error("closed context advanced or resumed");
    }
    let error = 0, event = 0;
    const offsets = [];
    for (let i = 0; i < frames; i++) {
      if (i && Math.abs(samples[i] - samples[i-1]) > 1e-6) {
        event++;
        const offset = i - transitions[event]?.[0];
        if (!(Math.abs(offset) <= 1)) throw Error("unexpected transition at " + i);
        offsets.push(offset);
      }
      const delta = Math.abs(samples[i] - transitions[event][1]);
      if (!(delta <= 1e-6)) throw Error("frame " + i + " got " + samples[i]);
      error = Math.max(error, delta);
    }
    if (failed || event !== transitions.length - 1) throw Error("incomplete graph");
    return { error, offsets, ...stats };
  } finally {
    worker?.terminate();
    URL.revokeObjectURL(timer);
    URL.revokeObjectURL(url);
    if (live && context.state !== "closed") await context.close();
  }
}

async function main() {
  const lines = execFileSync(process.argv[2], { encoding: "utf8", timeout: 20000 }).trim().split(/\r?\n/);
  console.log(lines.splice(0, 2).join("\n"));
  const transitions = lines.map(line => line.split(" ").map(Number));
  assert.deepEqual(transitions, [[0,0],[129,1],[256,.5],[385,-.25],[128000,.75],[130951,0]]);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ["--mute-audio"] });
  try {
    console.log(browser.version());
    const page = await browser.newPage();
    await page.route("**/*", route => route.fulfill({
      contentType: "text/html", body: "<title>Clock</title>",
      headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" }
    }));
    await page.goto("http://127.0.0.1/");
    for (const rate of [44100, 48000]) for (const live of [false, true]) {
      if (live) console.log(rate, await page.evaluate(measure, {
        rate, live, loss: true, builtin: false, transitions, moduleSource: "(" + install.toString() + ")()"
      }));
      for (const builtin of [false, true]) {
        console.log(rate, live ? "live" : "offline", builtin ? "GainNode" : "worklet");
        console.log(await page.evaluate(measure, {
          rate, live, builtin, transitions, moduleSource: "(" + install.toString() + ")()"
        }));
      }
    }
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
