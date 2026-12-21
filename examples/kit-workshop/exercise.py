"""Approve two reviewed workshop releases in new local slots, run and recover them."""

import argparse
import json
from pathlib import Path
import shutil

from prepare import ROOT, V1, V2, check, isolate, npm, run, sha, write_json

WARM = [17, 8, 0, 1, 0, 0, 0]
COOL = [0, 8, 17, 1, 0, 0, 0]


def build_native(root, release, binaries):
    # A shared Cargo output filename is not an artifact identity. Keep a private
    # copy at first build, then recheck that exact executable on later launches.
    crates = []
    if release not in binaries:
        build = run(root / 'native', 'cargo', 'build', '--offline', '--locked', '--message-format=json')
        messages = (json.loads(line) for line in build.splitlines())
        crates = [m for m in messages if m['reason'] == 'compiler-artifact']
        [exe] = [Path(m['executable']) for m in crates if m.get('executable')]
        dirty = {m['target']['name'] for m in crates if not m['fresh']}
        check({'workshop-host', 'workshop_palette'} <= dirty, 'missing local build')
        saved = root / exe.name
        shutil.copy(exe, saved)
        binaries[release] = saved, sha(saved)
    saved, digest = binaries[release]
    check(sha(saved) == digest, 'native build modified after approval')
    return saved, digest, crates


def execute(root, loop, chrome, release, binaries):
    """Use a private copy, never the registry itself, as a build directory."""
    app = root / 'portable/filter_app.wasm'
    plan = root / 'portable/filter.loop.toml'
    portable = json.loads(run(root, loop, 'run', plan, '--approve-plan', sha(plan),
                              '--gpu-for', 'app', '--lookup', 'palette:exposure=17',
                              '--frames', '1', '--headless', '--offline', '--json'))
    check(portable['response'] == WARM, 'portable Component provider changed')

    exe, binary_pin, crates = build_native(root, release, binaries)
    native = json.loads(run(root, exe, app))
    rebuilt = sorted(set(m['target']['name'] for m in crates if not m['fresh']))

    web = root / 'web'
    npm(web, 'ci')
    check(sha(web / 'palette/palette.mjs') == sha(web / 'node_modules/workshop-palette/palette.mjs'),
          'npm artifact differs from provider source')
    run(web, shutil.which('jco'), 'transpile', '../portable/filter_app.wasm', '--instantiation', 'async',
        '--no-wasi-shim', '--name', 'guest', '--no-typescript', '-o', '.')
    js = json.loads(run(web, 'node', 'node.mjs'))
    browser = json.loads(run(web, 'node', ROOT / 'chrome.mjs')) if chrome else None
    check(js == native and (not chrome or browser['response'] == native), 'trusted hosts disagree')
    return {'appSha256': sha(app), 'portable': portable['response'], 'native': native,
            'node': js, 'chrome': browser, 'rebuilt': rebuilt, 'nativeSha256': binary_pin,
            'freshArtifacts': sum(m['fresh'] for m in crates)}


def exercise(work, loop, trust, chrome):
    isolate(work)
    manifests = {v: work / v / 'kit.json' for v in (V1, V2)}
    approved = dict(zip(manifests, trust, strict=True))
    for v, path in manifests.items():
        check(sha(path) == approved[v], f'unreviewed kit: {v}')
    # This scripted example deliberately starts with two empty operator stores.
    stores = work / 'stores'
    stores.mkdir()
    binaries = {}
    journal = {'loopSha256': sha(loop), 'approved': approved, 'operations': [], 'runs': {}}

    def assembly(slot, action, *args, reject=None):
        text = run(work, loop, 'assembly', action, *args, '--store', stores / slot, reject=reject)
        result = text if reject else json.loads(text)
        journal['operations'].append({'consumer': slot, 'action': action, 'result': result})
        return result

    def verify(result, version):
        check(result['manifestSha256'] == approved[version] and
              result['manifest'] == json.loads(manifests[version].read_bytes()), 'wrong selected kit')
        return result

    def preview(slot, version):
        return verify(assembly(slot, 'preview', manifests[version]), version)

    def install(slot, version, plan):
        return verify(assembly(slot, 'install', manifests[version], '--approve', plan['approval']), version)

    def launch(slot, version, label):
        active = verify(assembly(slot, 'active'), version)
        root = work / 'runs' / label
        shutil.copytree(active['directory'], root)
        for provider in active['manifest']['providers']:
            for name, digest in provider['files'].items():
                check(sha(root / name) == digest, f'copy mismatch: {name}')
        outcome = execute(root, loop, chrome, active['manifestSha256'], binaries)
        check(outcome['native'] == (WARM if version == V1 else COOL), f'unexpected {label} tint')
        journal['runs'][label] = outcome
        print(label, outcome['native'], 'rebuilt:', len(outcome['rebuilt']), flush=True)
        return outcome

    first = preview('a', V1)
    assembly('a', 'install', manifests[V1], '--approve', '0' * 64, reject='E_KIT_APPROVAL')
    installed = install('a', V1, first)
    assembly('a', 'install', manifests[V1], '--approve', first['approval'], reject='E_KIT_APPROVAL')
    check(not (work / 'target').exists(), 'installation must not build the kit')
    baseline = launch('a', V1, 'original')

    update = preview('a', V2)
    check(sorted(update['changes']['modified']) == ['native', 'web'], 'unexpected provider diff')
    # Drift after review: the same approval must not authorize these bytes.
    source = work / V2 / 'native/palette/src/lib.rs'
    original = source.read_bytes()
    try:
        source.write_bytes(original + b'\ncompile_error!("unreviewed edit");\n')
        assembly('a', 'install', manifests[V2], '--approve', update['approval'], reject='E_KIT_PIN')
        check(assembly('a', 'active') == installed, 'broken update advanced the slot')
    finally:
        source.write_bytes(original)

    # The second consumer can adopt the fork while the first stays on v1.
    assembly('b', 'install', manifests[V2], '--approve', update['approval'], reject='E_KIT_APPROVAL')
    second = install('b', V2, preview('b', V2))
    check(assembly('a', 'active') == installed, 'consumer A changed with B')
    fork = launch('b', V2, 'fork')
    check(fork['appSha256'] == baseline['appSha256'], 'the app was rebuilt')
    check(fork['rebuilt'] == ['workshop-host', 'workshop_palette'] and fork['freshArtifacts'] > 0,
          f'unexpected Cargo rebuild: {fork["rebuilt"]}')

    upgraded = install('a', V2, update)
    launch('a', V2, 'upgraded')
    rollback = verify(assembly('a', 'preview-rollback'), V1)
    assembly('a', 'rollback', '--approve', update['approval'], reject='E_KIT_APPROVAL')
    # A rollback must use the immutable object, not the editable source folder.
    editable = work / V1 / 'web/host.mjs'
    previous = editable.read_bytes()
    try:
        editable.write_bytes(b'throw Error("not an installed snapshot")\n')
        restored = verify(assembly('a', 'rollback', '--approve', rollback['approval']), V1)
        launch('a', V1, 'restored')
    finally:
        editable.write_bytes(previous)
    assembly('a', 'revoke', '--generation', str(upgraded['generation']), reject='E_KIT_GENERATION')
    assembly('a', 'revoke', '--generation', str(restored['generation']))
    assembly('a', 'active', reject='E_KIT_INACTIVE')
    check(assembly('b', 'active') == second, 'revocation affected the other consumer')
    launch('b', V2, 'survivor')
    write_json(work / 'evidence.json', journal)
    print(work / 'evidence.json')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('work', type=Path)
    parser.add_argument('--loop', required=True, type=Path, help='trusted CLI executable')
    parser.add_argument('--trust-kits', nargs=2, required=True, metavar=('V1_SHA256', 'V2_SHA256'),
                        help='authorize running both reviewed kits and exercising their lifecycle')
    parser.add_argument('--chrome', action='store_true', help='also run with Playwright and existing Chrome')
    args = parser.parse_args()
    exercise(args.work.resolve(), args.loop.resolve(), args.trust_kits, args.chrome)
