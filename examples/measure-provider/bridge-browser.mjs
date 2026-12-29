import assert from 'node:assert/strict';
import {admit, api, offlineWorker} from './browser.mjs';
import {admitConsumer} from './consumer.mjs';

// Everything below this boundary runs inside one disposable module worker.
// Only the host can select a provider or reserve the next consumer invocation.
function serveBridge(bindings, api, pin) {
  self.onmessage = async ({data}) => {
    try {
      if (navigator.onLine || data.pin !== pin) throw Error('Unexpected environment');
      const load = async name => {
        if (!Object.hasOwn(data.modules, name)) throw Error('Unknown core module');
        return WebAssembly.compile(data.modules[name]);
      };
      const start = async name => {
        if (name === 'trusted') return value => {
          if (value > 0x7fffffff) throw value;
          return value * 2;
        };
        // Separate instances, each with an empty dependency grant.
        const provider = await bindings[name].instantiate(load, Object.create(null));
        const double = provider[api].double;
        if (typeof double !== 'function') throw Error('Missing double');
        return value => {
          try { return double(value); }
          catch (error) {
            if (!bindings[name].typed(error)) throw error;
            throw error.payload;
          }
        };
      };

      let selected, pending, active, disposed = false;
      const owners = new Set();
      function release(owner) {
        if (!owners.delete(owner)) throw Error('Invalid disposal');
        owner.double = undefined;
      }
      function close() {
        disposed = true;
        selected = pending = undefined;
        for (const owner of owners) release(owner);
      }
      async function select(candidates) {
        if (disposed) throw Error('closed');
        if (candidates.length !== 1) throw Error('ambiguous');
        const [name] = candidates;
        if (!['rust', 'typescript', 'trusted', 'trap'].includes(name)) throw Error('unknown');
        const invoke = await start(name);
        const next = {name, double(value) {
          active.invoked = next;
          return invoke(value);
        }};
        owners.add(next);
        const previous = selected;
        selected = next;
        if (previous && previous !== pending) release(previous);
        return next;
      }
      // jco drops the version from its JS key. admitConsumer checked the
      // original Component for the exact version and closed import surface.
      const {run} = await bindings.consumer.instantiate(load, {
        'sample:measure/scale': {
          double(value) {
            if (!active || active.called || active.value !== value) throw Error('Invalid dispatch');
            active.called = true;
            return active.owner.double(value);
          },
        },
      });

      function reserve(owner, value) {
        if (disposed || owner !== selected) throw Error('stale');
        if (pending) throw Error('busy');
        pending = owner;
        let used = false;
        return () => {
          if (used || disposed) throw Error('stale');
          used = true;
          active = {owner, value, called: false};
          try {
            let result;
            try { result = {ok: run(value)}; }
            catch (error) {
              if (!bindings.consumer.typed(error)) throw error;
              result = {err: error.payload};
            }
            if (!active.called) throw Error('Consumer bypassed service');
            if (active.invoked !== owner) throw Error('Reserved provider did not run');
            return {name: active.invoked.name, result};
          } finally {
            active = pending = undefined;
            if (owner !== selected) release(owner);
          }
        };
      }
      async function denied(action, reason) {
        try { await action(); }
        catch (error) {
          if (reason === 'trap' ? error instanceof WebAssembly.RuntimeError : error.message === reason) return;
          throw error;
        }
        throw Error('Missing denial: ' + reason);
      }
      const receipt = [];
      const rust = await select(['rust']);
      await denied(() => select(['rust', 'rust']), 'ambiguous');
      await denied(() => select(['missing']), 'unknown');
      await denied(() => select(['trap']), 'trap');
      if (selected !== rust || owners.size !== 1) throw Error('Failed staging changed binding');

      // Admit a real call before cutover. Only this ticket can still invoke Rust.
      const first = data.inputs[0];
      const initial = data.inputs.slice(0, -1).map(value => reserve(rust, value)());
      const finish = reserve(rust, data.inputs.at(-1));
      const typescript = await select(['typescript']);
      await denied(() => reserve(rust, first), 'stale');
      await denied(() => reserve(typescript, first), 'busy');
      function record(owner, calls) {
        if (calls.some(call => call.name !== owner.name)) throw Error('Wrong dispatch');
        receipt.push({name: calls[0].name, results: calls.map(call => call.result)});
      }
      const last = finish();
      await denied(finish, 'stale');
      if (rust.double || owners.size !== 1) throw Error('Old provider still held');
      record(rust, [...initial, last]);
      record(typescript, data.inputs.map(value => reserve(typescript, value)()));
      const trusted = await select(['trusted']);
      await denied(() => reserve(typescript, first), 'stale');
      record(trusted, data.inputs.map(value => reserve(trusted, value)()));
      const canceled = reserve(trusted, first);
      close();
      await denied(canceled, 'stale');
      await denied(() => reserve(trusted, first), 'stale');
      await denied(() => select(['rust']), 'closed');
      if (owners.size || pending || active) throw Error('Incomplete teardown');
      self.postMessage({ready: pin, receipt});
    } catch (error) { self.postMessage({failure: 'Bridge failed: ' + error.message}); }
  };
}

export async function browserBridge({bytes, pins, inputs, chromium, executablePath, transpile}) {
  assert(Array.isArray(inputs) && inputs.length >= 2 && inputs.length <= 256 &&
    inputs.every(value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff));
  assert.throws(() => admit(bytes.wrong, pins.wrong), /unexpected export sample:measure\/scale@2\.0\.0/);
  assert.throws(() => admit(bytes.clock, pins.clock), /imports denied/);
  assert.throws(() => admit(bytes.shape, pins.shape), /Unexpected component world/);
  assert.throws(() => admit(bytes.rust, pins.typescript), /artifact pin mismatch/);

  const files = {};
  const wrappers = [];
  for (const name of ['consumer', 'rust', 'typescript', 'trap']) {
    const check = name === 'consumer' ? admitConsumer : admit;
    const component = check(bytes[name], pins[name]);
    const translation = await transpile(component, {
      name, instantiation: 'async', wasiShim: false, nodejsCompat: false,
      typescript: false, base64Cutoff: 0,
    });
    assert.deepEqual(translation.imports, name === 'consumer' ? ['sample:measure/scale'] : []);
    const source = new TextDecoder().decode(translation.files[name + '.js']);
    for (const [path, contents] of Object.entries(translation.files)) {
      if (path === name + '.js') continue;
      assert(path.startsWith(name + '.') && /^[a-z]+\.core\d*\.wasm$/.test(path));
      files[path] = contents;
    }
    // Keep each jco binding and its typed WIT error constructor private.
    const marker = 'class ComponentError extends Error {';
    assert.equal(source.split(marker).length, 2);
    const script = source.replace('export function instantiate(', 'function instantiate(')
      .replace(marker, marker + ' static { errorType = this; }');
    wrappers.push(`${name}: (() => { let errorType;
      ${script}
      return {instantiate, typed: e => e instanceof errorType};
    })()`);
  }
  files['scale.js'] = Buffer.from(`(${serveBridge})({${wrappers.join(',')}}, "${api}", "${pins.consumer}");`);
  const {proof} = await offlineWorker({files, chromium, executablePath, pin: pins.consumer, inputs, oneShot: true});
  return proof;
}
