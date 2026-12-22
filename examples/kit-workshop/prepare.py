"""Create offline kit candidates; never install or run them here."""

import argparse
import difflib
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import tomllib

ROOT = Path(__file__).resolve().parent
LOCKS = ('native/Cargo.lock', 'web/package-lock.json')
GROUPS = {'native': 'cargo', 'web': 'npm', 'portable': 'component'}
V1, V2, V3 = '1.0.0', '1.1.0', '1.2.0'


def sha(path):
    return sha256(path.read_bytes()).hexdigest()


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def write_json(path, data):
    path.write_bytes((json.dumps(data, indent=2, sort_keys=True) + '\n').encode())


def isolate(work):
    temp = work / 'tmp'
    temp.mkdir(exist_ok=True)
    os.environ.update(TMP=str(temp), TEMP=str(temp), TMPDIR=str(temp),
                      CARGO_NET_OFFLINE='true', CARGO_TARGET_DIR=str(work / 'target'),
                      npm_config_userconfig=str(work / 'empty.npmrc'),
                      npm_config_globalconfig=str(work / 'empty-global.npmrc'),
                      npm_config_cache=str(work / 'npm-cache'), npm_config_offline='true',
                      npm_config_ignore_scripts='true', npm_config_update_notifier='false')


def run(cwd, *args, reject=None):
    result = subprocess.run(args, cwd=cwd, capture_output=True, text=True, encoding='utf-8')
    if reject is not None:
        check(result.returncode and reject in result.stdout + result.stderr,
              f'expected {reject}: {result.stdout} {result.stderr}')
        return reject
    check(not result.returncode, f'{args[0]} failed: {result.stderr[-2500:]} {result.stdout[-400:]}')
    return result.stdout.strip()


def npm(cwd, *args):
    return run(cwd, shutil.which('npm'), *args, '--offline', '--ignore-scripts', '--no-fund', '--no-audit')


def seed(source, wit, profile):
    # Only the reviewed host templates, public WIT and exact profile inputs.
    for folder, files in {
        'native': ['Cargo.toml', 'Cargo.lock', 'src/main.rs', 'palette/Cargo.toml', 'palette/src/lib.rs'],
        'web': ['package.json', 'host.mjs', 'node.mjs', 'palette/package.json', 'palette/palette.mjs'],
    }.items():
        for name in files:
            path = source / folder / name
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(ROOT / folder / name, path)
    for name in ('tones.wit', 'deps/runtime/runtime.wit'):
        path = source / 'native/wit' / name
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(wit / name, path)
    copy_profile(source, profile, 'warm')


def copy_profile(source, profile, provider):
    plan = tomllib.loads(profile.read_text(encoding='utf-8'))
    files = [plan['program'], *plan['component']]
    check([p['file'] for p in files] == ['program.json', 'filter_app.wasm', f'filter_{provider}.wasm'],
          f'use the {provider} filter profile')
    portable = source / 'portable'
    portable.mkdir()
    shutil.copyfile(profile, portable / 'filter.loop.toml')
    for entry in files:
        path = portable / entry['file']
        shutil.copyfile(profile.parent / path.name, path)
        check(sha(path) == entry['sha256'], f'profile pin mismatch: {path.name}')


def fork(source, destination):
    shutil.copytree(source, destination)
    for name, old, new in [
        ('native/palette/src/lib.rs', '[level, level / 2, 0]', '[0, level / 2, level]'),
        ('web/palette/palette.mjs', 'red: level, green: level >> 1, blue: 0',
         'red: 0, green: level >> 1, blue: level'),
        *[(path, V1, V2) for path in ('native/Cargo.toml', 'native/palette/Cargo.toml',
                                     'web/package.json', 'web/palette/package.json')],
    ]:
        path = destination / name
        contents = path.read_bytes()
        check(old.encode() in contents, f'review fork against {name}')
        path.write_bytes(contents.replace(old.encode(), new.encode()))
    # Resolve only the local packages; retain the reviewed Wasmtime lock.
    run(destination / 'native', 'cargo', 'metadata', '--format-version=1', '--offline',
        '--filter-platform', target(destination))


def target(path):
    return next(line.split()[1] for line in run(path, 'rustc', '-vV').splitlines() if line.startswith('host:'))


def package(source, version, toolchain):
    native, web = source / 'native', source / 'web'
    run(native, 'cargo', 'metadata', '--locked', '--format-version=1', '--no-deps')
    npm(web / 'palette', 'pack', '--pack-destination', '..')
    npm(web, 'install', '--package-lock-only')
    return manifest(source, version, toolchain)


def manifest(source, version, toolchain):
    providers = []
    files = {}
    for folder, kind in GROUPS.items():
        pins = {path.relative_to(source).as_posix(): sha(path)
                for path in sorted((source / folder).rglob('*')) if path.is_file()}
        providers.append({'id': folder, 'kind': kind, 'files': pins})
        files.update(pins)

    def digest(locks):
        selection = {k: v for k, v in files.items() if (k in LOCKS) == locks}
        return sha256(json.dumps(selection, sort_keys=True, separators=(',', ':')).encode()).hexdigest()

    manifest = source / 'kit.json'
    write_json(manifest, {'schema': 1, 'name': 'kit-workshop', 'version': version,
                          'target': target(source), 'contract': 'filter:tones/palette@1.0.0',
                          'sourceSha256': digest(False), 'lockSha256': digest(True),
                          'toolchain': toolchain, 'providers': providers})
    print(version, sha(manifest))
    return files


def prepare(work, wit, profile, cool_profile=None):
    work.mkdir(parents=True)
    isolate(work)
    a, b = work / V1, work / V2
    seed(a, wit, profile)
    fork(a, b)
    tools = '; '.join(f'{tool}: {run(work, shutil.which(tool), "--version").splitlines()[0].removeprefix(tool + " ")}'
                      for tool in ('rustc', 'cargo', 'node', 'npm', 'jco'))
    pins = package(a, V1, tools), package(b, V2, tools)
    changed = [name for name in sorted(set(pins[0]) | set(pins[1])) if pins[0].get(name) != pins[1].get(name)]
    check(set(LOCKS).issubset(changed) and not any(p.startswith('portable/') for p in changed),
          'expected two new locks and unchanged portable inputs')
    diff = []
    for name in changed:
        if name.endswith('.tgz'):
            diff.append(f'{name}: {pins[0].get(name)} -> {pins[1].get(name)}\n')
        else:
            lines = [path.read_text(encoding='utf-8').splitlines(True) for path in (a / name, b / name)]
            diff.extend(difflib.unified_diff(*lines, 'before/' + name, 'after/' + name))
    (work / 'fork.diff').write_bytes(''.join(diff).encode())
    if cool_profile:
        # Keep both trusted packages (including tarball, locks and WIT) byte-identical.
        for folder in ('native', 'web'):
            shutil.copytree(b / folder, work / V3 / folder)
        copy_profile(work / V3, cool_profile, 'cool')
        manifest(work / V3, V3, tools)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('work', type=Path, help='new private working directory')
    parser.add_argument('wit', type=Path, help='public filter WIT directory including runtime dependency')
    parser.add_argument('profile', type=Path, help='reviewed default warm filter.loop.toml')
    parser.add_argument('--cool-profile', type=Path, help='also package the local portable upgrade')
    args = parser.parse_args()
    prepare(args.work.resolve(), args.wit.resolve(), args.profile.resolve(), args.cool_profile)
