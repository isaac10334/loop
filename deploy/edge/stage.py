"""Stage only independently pinned public kit bytes into a new Worker directory."""
import argparse
import base64
import hashlib
import json
import runpy
import shutil
from pathlib import Path

HERE = Path(__file__).resolve().parent
probe = runpy.run_path(str(HERE.parent / 'probe-registry.py'))
require = probe['require']
document = probe['document']


def pinned(path, limit, digest):
    with path.open('rb') as f:
        data = f.read(limit + 1)
    require(len(data) <= limit and hashlib.sha256(data).hexdigest() == digest,
            'size limit exceeded or reviewed hash mismatch')
    return data


def stage(menu, sha256, packages, out):
    selection = document(pinned(menu, probe['MENU_LIMIT'], sha256), {'entries', 'kits'})
    require(selection['entries'] == [], 'kit-only snapshot required')
    rows = probe['kit_rows'](selection['kits'])
    blobs = {}
    for row in rows:
        digest = row['packageSha256']
        raw = pinned(packages / digest, row['sizeBytes'], digest)
        require(len(raw) == row['sizeBytes'], 'wrong package size')
        package = document(raw, {'manifest', 'blobs'})
        manifest = base64.b64decode(package['manifest'], validate=True)
        require(hashlib.sha256(manifest).hexdigest() == row['manifestSha256'], 'manifest mismatch')
        data = json.loads(manifest, object_pairs_hook=probe['unique'])
        require(all(data[k] == row[k] for k in probe['KIT_LABELS']), 'kit metadata mismatch')
        pins = {pin for provider in data['providers'] for pin in provider['files'].values()}
        require(pins == package['blobs'].keys(), 'package must contain exactly the named files')
        for pin, encoded in package['blobs'].items():
            require(hashlib.sha256(base64.b64decode(encoded, validate=True)).hexdigest() == pin,
                    'file hash mismatch')
        blobs[digest] = raw
    out.mkdir()
    assets = out / 'assets'
    assets.mkdir()
    for digest, raw in blobs.items():
        (assets / digest).write_bytes(raw)
    # Write config last. Never stage the private menu, a checkout or a parent directory.
    shutil.copyfile(HERE / 'reader.mjs', out / 'reader.mjs')
    listing = json.dumps({'schema': 1, 'kits': rows}, sort_keys=True)
    (out / 'index.mjs').write_text(
        "import {reader} from './reader.mjs';\nexport default reader(" + listing + ');\n', encoding='utf-8')
    config = {'name': 'registry', 'main': 'index.mjs', 'compatibility_date': '2026-01-01',
              'workers_dev': True, 'preview_urls': False,
              'assets': {'directory': './assets', 'binding': 'ASSETS', 'run_worker_first': True}}
    (out / 'wrangler.json').write_text(json.dumps(config, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('menu', type=Path)
    parser.add_argument('sha256')
    parser.add_argument('packages', type=Path)
    parser.add_argument('out', type=Path)
    stage(**vars(parser.parse_args()))
