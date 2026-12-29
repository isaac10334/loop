"""Exercise a reviewed portable-only upgrade in two new private stores."""

import argparse
from contextlib import contextmanager
import json
from pathlib import Path
import sys
import tomllib

from exercise import COOL, WARM
from prepare import GROUPS, LOCKS, ROOT, V2, V3, check, isolate, run, sha, target, write_json

CONTRACT = 'filter:tones/palette@1.0.0'
PROFILE = 'portable/filter.loop.toml'
GRANTS = ['--gpu-for', 'app', '--lookup', 'palette:exposure=17']


@contextmanager
def corrupt_candidate(path):
    """Temporarily break an editable input, never a stored object."""
    original = path.read_bytes()
    try:
        path.write_bytes(b'unreviewed edit')
        yield
    finally:
        path.write_bytes(original)


def review_profile(profile, manifest, tone):
    """Check both layers of pins. Return everything that must survive a swap."""
    files = next(p['files'] for p in manifest['providers'] if p['id'] == 'portable')
    check(sha(profile) == files[PROFILE], 'profile not reviewed')
    plan = tomllib.loads(profile.read_text(encoding='utf-8'))
    app, palette = plan['component']
    check(plan['root'] == app['id'] == 'app' and palette['id'] == 'palette' and
          app['bindings'][CONTRACT] == 'palette' and
          app['bindings']['loopkit:runtime/gpu@0.1.0'] == '$host' and
          palette['bindings']['loopkit:runtime/lookup@0.1.0'] == '$host', 'wrong importer')
    for entry, name in [(app, 'filter_app.wasm'), (palette, f'filter_{tone}.wasm'),
                        (plan['program'], 'program.json')]:
        check(entry['file'] == name and entry['sha256'] == files['portable/' + name],
              f'unreviewed binding: {name}')
    # Compare the entire parsed profile except the two provider identity fields.
    provider = palette.pop('sha256')
    palette.pop('file')
    return plan, provider


def exercise(work, loop, trust, oracle):
    isolate(work)
    out = work / 'portable-runs'
    out.mkdir()
    approved = dict(zip((V2, V3), trust, strict=True))
    candidates = [work / v / 'kit.json' for v in approved]
    evidence = {'loopSha256': sha(loop), 'oracleSha256': sha(oracle), 'grants': GRANTS,
                'approved': approved, 'operations': [], 'runs': {}}

    def assembly(slot, action, *args, reject=None):
        text = run(out, loop, 'assembly', action, *args, '--store', out / slot, reject=reject)
        result = text if reject else json.loads(text)
        evidence['operations'].append({'slot': slot, 'action': action, 'result': result})
        return result

    def stage(slot, version, current=None):
        pin = approved[version]
        request = out / f'{slot}-{version}.json'
        write_json(request, {'schema': 1, 'manifestSha256': pin, 'target': target(work),
                             'contract': CONTRACT, 'providers': GROUPS, 'locks': LOCKS})
        selection = assembly(slot, 'resolve', request, *candidates)
        check(selection['manifestSha256'] == pin and selection['manifest']['version'] == version,
              'wrong candidate')
        profile = Path(selection['manifestPath']).parent / PROFILE
        reviewed = review_profile(profile, selection['manifest'], 'warm' if version == V2 else 'cool')
        args = ('stage', selection['manifestPath'], '--approve', selection['approval'])
        if current is not None:
            with corrupt_candidate(work / version / PROFILE):
                assembly(slot, *args, reject='E_KIT_PIN')
                check(assembly(slot, 'active') == current, 'failed stage switched the provider')
        stored = assembly(slot, *args)
        check(stored['manifestSha256'] == pin, 'wrong snapshot')
        change = assembly(slot, 'preview-activation', pin)
        check(change['manifestSha256'] == pin, 'wrong activation')
        return change, reviewed

    def activate(slot, change):
        return assembly(slot, 'activate', change['manifestSha256'], '--approve', change['approval'])

    def launch(slot, selected, version, label):
        active = assembly(slot, 'active')
        check(active == selected and active['manifestSha256'] == approved[version], 'wrong selection')
        profile = Path(active['directory']) / PROFILE
        tone, reply = ('warm', WARM) if version == V2 else ('cool', COOL)
        plan, provider = review_profile(profile, active['manifest'], tone)
        check(plan == invariant, 'consumer, program or bindings changed')
        composed = json.loads(run(out, loop, 'compose', profile))
        check(composed['sha256'] == sha(profile), 'unreviewed composition')
        rgba = out / f'{label}.rgba'
        result = json.loads(run(out, loop, 'run', profile, '--approve-plan', composed['sha256'],
                                *GRANTS, '--frames', '1', '--headless', '--offline', '--json', '--rgba', rgba))
        check(result['sha256'] == composed['sha256'] and result['frames'] == 1 and
              result['componentSha256'] == composed['componentSha256'] and result['response'] == reply,
              'wrong composition, tint or retirement count')
        comparison = run(out, sys.executable, '-B', oracle, rgba, '--provider', tone, '--shader', 'normal')
        evidence['runs'][label] = {'generation': active['generation'], 'kit': approved[version],
                                   'appSha256': plan['component'][0]['sha256'], 'providerSha256': provider,
                                   'rgbaSha256': sha(rgba), 'oracle': comparison, 'result': result}
        print(label, result['response'], comparison, flush=True)

    first, (invariant, warm) = stage('a', V2)
    original = activate('a', first)
    second, _ = stage('b', V2)
    sibling = activate('b', second)
    update, (alternate, cool) = stage('a', V3, original)
    check(update['changes']['modified'] == ['portable'], 'expected only a portable change')
    check(assembly('a', 'active') == original, 'staging switched the provider')
    check(invariant == alternate and warm != cool, 'expected only a provider swap')
    launch('a', original, V2, 'original')
    launch('b', sibling, V2, 'sibling-before')
    assembly('a', 'activate', approved[V3], '--approve', first['approval'], reject='E_KIT_APPROVAL')
    check(assembly('a', 'active') == original, 'stale approval switched the provider')
    upgraded = activate('a', update)
    launch('a', upgraded, V3, 'upgraded')
    launch('b', sibling, V2, 'sibling-during')
    with corrupt_candidate(work / V2 / 'portable/filter_warm.wasm'):
        back = assembly('a', 'preview-rollback')
        check(back['manifestSha256'] == approved[V2], 'wrong rollback')
        restored = assembly('a', 'rollback', '--approve', back['approval'])
        check([x['generation'] for x in (original, upgraded, restored, sibling)] == [1, 2, 3, 1],
              'unexpected consumer generations')
        assembly('a', 'revoke', '--generation', str(upgraded['generation']), reject='E_KIT_GENERATION')
        launch('a', restored, V2, 'restored')
    assembly('a', 'revoke', '--generation', str(restored['generation']))
    assembly('a', 'active', reject='E_KIT_INACTIVE')
    launch('b', sibling, V2, 'sibling-after')
    write_json(out / 'evidence.json', evidence)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('work', type=Path)
    parser.add_argument('--loop', required=True, type=Path)
    parser.add_argument('--trust-kits', nargs=2, required=True, metavar=('WARM_SHA256', 'COOL_SHA256'))
    parser.add_argument('--oracle', type=Path, default=ROOT.parent / 'composed-filter/oracle.py')
    args = parser.parse_args()
    exercise(args.work.resolve(), args.loop.resolve(), args.trust_kits, args.oracle.resolve())
