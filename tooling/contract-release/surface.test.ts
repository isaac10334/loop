import { expect, test } from 'bun:test';
import { compareContracts } from './surface';

// Same arena layout as wasm-tools component wit --json. Owning the argument
// allows the parser to reuse the result handle and drop one arena entry.
function fixture(mode: 'borrow' | 'own' = 'borrow', version = '1.0.0') {
  const keys = { interface: { id: 0 } }, colors = { interface: { id: 1 } };
  const own = { name: null, kind: { handle: { own: 2 } }, owner: null };
  const types: Record<string, unknown>[] = [
    { name: 'key', kind: { type: 'u32' }, owner: { interface: 0 } },
    { name: 'key', kind: { type: 0 }, owner: { interface: 1 } },
    { name: 'swatch', kind: 'resource', owner: { interface: 1 } },
    { name: null, kind: { handle: { [mode]: 2 } }, owner: null },
  ];
  if (mode === 'borrow') types.push(own);
  const functions = {
    open: { name: 'open', kind: 'freestanding', params: [{ name: 'id', type: 1 }], result: types.length - 1 },
    value: { name: 'value', kind: 'freestanding', params: [{ name: 's', type: 3 }], result: 'u32' },
  };
  const declarations: Record<string, number> = { key: 1, swatch: 2 };
  return {
    packages: [
      { name: 'sample:identity@1.0.0', interfaces: { keys: 0 }, worlds: {} },
      { name: 'sample:palette@' + version, interfaces: { colors: 1 }, worlds: { client: 0, provider: 1 } },
    ],
    interfaces: [
      { name: 'keys', types: { key: 0 }, functions: {}, package: 0 },
      { name: 'colors', types: declarations, functions, package: 1 },
    ] as const,
    worlds: [
      { name: 'client', imports: { 'interface-0': keys, 'interface-1': colors }, exports: {}, package: 1 },
      { name: 'provider', imports: { 'interface-0': keys }, exports: { 'interface-1': colors }, package: 1 },
    ],
    types,
  };
}

const client = 'sample:palette/client@1.0.0';
const change = { path: 'sample:palette/colors.value.param.s', from: 'borrow', to: 'own' };

test('flags the old consumer but excludes a world only exporting the changed interface', () => {
  expect(compareContracts(fixture(), fixture('own', '2.0.0'))).toEqual({
    changed: true, affectedImporters: [client], ownershipChanges: [change],
  });
});

test('follows aliases to a changed handle even at the same version', () => {
  function aliased(mode: 'borrow' | 'own') {
    const doc = fixture(mode), colors = doc.interfaces[1];
    colors.types.arg = doc.types.length;
    colors.functions.value.params[0].type = colors.types.arg;
    doc.types.push({ name: 'arg', kind: { type: 3 }, owner: { interface: 1 } });
    return doc;
  }
  expect(compareContracts(aliased('borrow'), aliased('own'))).toEqual({
    changed: true, affectedImporters: [client], ownershipChanges: [change],
  });
});

test('reports dependency changes through use aliases and distinguishes version skew', () => {
  const doc = fixture();
  doc.types[0].kind = { type: 'string' };
  expect(compareContracts(fixture(), doc)).toEqual({
    changed: true, affectedImporters: [client, 'sample:palette/provider@1.0.0'], ownershipChanges: [],
  });
  expect(compareContracts(fixture(), fixture('borrow', '2.0.0'))).toEqual({
    changed: true, affectedImporters: [client], ownershipChanges: [],
  });
});

test('renumbering the handle arena preserves the surface', () => {
  const doc = fixture();
  [doc.types[3], doc.types[4]] = [doc.types[4], doc.types[3]];
  doc.interfaces[1].functions.value.params[0].type = 4;
  doc.interfaces[1].functions.open.result = 3;
  expect(compareContracts(fixture(), doc)).toEqual({ changed: false, affectedImporters: [], ownershipChanges: [] });
});

test('compares free world functions and refuses unrecognized signature fields', () => {
  function worldFunction(result: string) {
    const doc = fixture();
    const run = { name: 'run', kind: 'freestanding', params: [], result };
    doc.worlds[0].exports = { run: { function: run } };
    return { doc, run };
  }
  const before = worldFunction('u32'), after = worldFunction('string');
  expect(compareContracts(before.doc, after.doc)).toEqual({
    changed: true, affectedImporters: [], ownershipChanges: [],
  });
  Object.assign(after.run, { futureField: true });
  expect(() => compareContracts(before.doc, after.doc)).toThrow('unexpected field futureField');
});

test('rejects malformed references, cycles and unsupported shapes even when identical', () => {
  for (const kind of [{ type: 99 }, { type: 0 }, { list: 'u32' }, { handle: { borrow: 1 } }]) {
    const doc = fixture();
    doc.types[0].kind = kind;
    expect(() => compareContracts(doc, doc)).toThrow('Out-of-profile');
  }
  const doc = fixture();
  doc.interfaces[1].functions.value.kind = 'method';
  expect(() => compareContracts(doc, doc)).toThrow('freestanding');
  expect(() => compareContracts({}, {})).toThrow('malformed');
});
