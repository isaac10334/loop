"""Stage a reviewed selection on a dedicated, unpublished managed writer. Never switch traffic."""
import argparse
import base64
from contextlib import closing
import hashlib
import http.client
import json
from pathlib import Path
import re
import runpy
import sys

probe = runpy.run_path(str(Path(__file__).with_name('probe-registry.py')))
require = probe['require']
LABELS = probe['LABELS']
PROOF = {'source_sha256', 'target', 'license', 'revision'}


def review(plan, sha256, files):
    data = probe['pinned'](plan, probe['MENU_LIMIT'], sha256)
    selection = probe['document'](data, {'kits', 'provider', 'project_id'})
    provider = selection['provider']
    require(isinstance(provider, dict) and provider.keys() == LABELS | PROOF | {'digest', 'source'}
            and all(isinstance(v, str) for v in provider.values()), 'unexpected provider fields')
    require(all(re.fullmatch(r'[!-~]{1,128}', s) for s in [selection['project_id'],
            *(provider[k] for k in LABELS)]), 'invalid provider label')
    require(re.fullmatch(r'[A-Za-z0-9:/_.@-]+', provider['wit_world']), 'invalid WIT world')
    choice = {k: v for k, v in provider.items() if k not in LABELS}
    # The writer, never the operator, allocates the actual release ID.
    probe['catalog']([dict(choice, release_id='0' * 32)], menu=True)
    wasm = probe['pinned'](files / provider['digest'], 192 * 1024, provider['digest'])
    require(wasm.startswith(b'\0asm\x0d\0\x01\0'), 'expected Component')
    packages = probe['reviewed_packages'](selection['kits'], files)
    return selection, wasm, packages


def request(port, route, credential, body=None, *, kit=False):
    # No redirects, ambient proxy, cookies or credential forwarding between endpoints.
    headers = {'X-Loop-Admin-Token': credential} if kit else {'Authorization': 'Bearer ' + credential}
    if body is not None:
        headers['Content-Type'] = 'application/octet-stream' if kit else 'application/json'
    with closing(http.client.HTTPConnection('127.0.0.1', port, timeout=15)) as conn:
        conn.request('GET' if body is None else 'POST', '/api/v1/' + route, body, headers)
        with conn.getresponse() as response:
            require(response.status == (200 if body is None else 201), 'unexpected writer status')
            raw = response.read(512 * 1024 + 1)
            require(len(raw) <= 512 * 1024, 'oversized writer reply')
            if route.startswith('blobs/'):
                return raw
            require(response.headers.get_content_type() == 'application/json', 'expected JSON')
            return json.loads(raw, object_pairs_hook=probe['unique'])


def promote(reviewed, port, credentials):
    plan, wasm, packages = reviewed
    provider = plan['provider']
    required = {'publisher', 'operator'} if packages else {'publisher'}
    require(isinstance(credentials, dict) and credentials.keys() == required
            and all(isinstance(v, str) and re.fullmatch(r'[!-~]{1,512}', v) for v in credentials.values())
            and credentials['publisher'] != credentials.get('operator'), 'wrong credential set')
    publisher = credentials['publisher']
    context = request(port, 'orgs', publisher)
    org = context['org']
    require(context['private_releases'] is True and sorted(context['scopes']) == ['read', 'write']
            and org['slug'] == provider['org_slug'], 'expected managed publisher')
    destination = dict(org_id=org['id'], org_slug=org['slug'], project_id=plan['project_id'],
                       project_slug=provider['project_slug'], visibility='public')
    require(any(p['id'] == plan['project_id'] and p['slug'] == provider['project_slug']
                and p['org_id'] == org['id'] and p['visibility'] == 'public'
                for p in context['projects']), 'expected reviewed public destination')
    for row in plan['kits']:
        digest = row['packageSha256']
        reply = request(port, 'kits/' + digest, credentials['operator'], packages[digest], kit=True)
        require(probe['kit_rows']([reply]) == [row], 'kit receipt mismatch')
    claims = {k: provider[k] for k in PROOF}
    labels = {k: provider[k] for k in LABELS}
    payload = dict(labels, expected_project_id=plan['project_id'], expected_visibility='public',
                   create_only=True, require_component=True, requested_capabilities=[],
                   expected_sha256=provider['digest'], provenance=claims,
                   wasm_base64=base64.b64encode(wasm).decode('ascii'))
    receipt = request(port, 'components', publisher, json.dumps(payload).encode())
    release = receipt['component']
    expected = dict(destination, **{k: labels[k] for k in ('name', 'version', 'wit_world')},
                    digest=provider['digest'], size_bytes=len(wasm), provenance=claims,
                    wit_source='', requested_capabilities=[], forked_from_digest=None)
    require(all(release[k] == v for k, v in expected.items()) and not release.get('forked_from_release_id')
            and type(receipt['truth_event_seq']) is int and receipt['truth_event_seq'] > 0,
            'provider receipt mismatch')
    choice = dict(claims, source=provider['source'], digest=provider['digest'], release_id=release['release_id'])
    probe['catalog']([choice], menu=True)
    require(request(port, 'blobs/' + choice['digest'], publisher) == wasm, 'provider readback mismatch')
    evidence = dict(project_id=plan['project_id'], release_id=choice['release_id'],
                    truth_event_seq=receipt['truth_event_seq'], **labels)
    return dict(schema=1, entries=[choice], kits=plan['kits']), evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('plan', type=Path)
    parser.add_argument('sha256')
    parser.add_argument('files', type=Path)
    parser.add_argument('--writer-port', type=int)
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    reviewed = review(args.plan, args.sha256, args.files)
    if args.writer_port is None and args.out is None:
        print('Local pins checked; no requests sent')
        return
    require(args.out is not None and args.writer_port and 1 <= args.writer_port <= 65535,
            'supply both --writer-port and --out')
    raw = sys.stdin.buffer.read(4097)
    require(len(raw) <= 4096, 'credentials too large')
    credentials = json.loads(raw, object_pairs_hook=probe['unique'])
    args.out.mkdir(mode=0o700)  # Never replace a live menu or an earlier attempt.
    menu, evidence = promote(reviewed, args.writer_port, credentials)
    data = json.dumps(menu, sort_keys=True, ensure_ascii=False).encode('utf-8')
    evidence.update(menu_sha256=hashlib.sha256(data).hexdigest(), plan_sha256=args.sha256)
    with (args.out / 'receipt.json').open('x', encoding='utf-8') as dest:
        json.dump(evidence, dest, sort_keys=True)
    require(len(data) <= probe['MENU_LIMIT'], 'menu too large')
    with (args.out / 'menu.json').open('xb') as dest:
        dest.write(data)
    print('Candidate menu SHA-256:', hashlib.sha256(data).hexdigest())


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('Promotion stopped. Check inputs and reconcile any writer effects before retrying.')
