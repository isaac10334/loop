"""Stage only independently pinned public kit bytes into a new Worker directory."""
import argparse
import json
import runpy
import shutil
from pathlib import Path

HERE = Path(__file__).resolve().parent
probe = runpy.run_path(str(HERE.parent / 'probe-registry.py'))
require = probe['require']
document = probe['document']


def stage(menu, sha256, packages, out):
    selection = document(probe['pinned'](menu, probe['MENU_LIMIT'], sha256), {'entries', 'kits'})
    require(selection['entries'] == [], 'kit-only snapshot required')
    rows = selection['kits']
    blobs = probe['reviewed_packages'](rows, packages)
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
