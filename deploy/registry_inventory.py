"""Compare a restored tenant with an independently authenticated source export.

The caller verifies source provenance before parsing or restoring anything. Neither
bundle_sha256 nor a new export from the destination authenticates the baseline.
"""
import base64
import hashlib


def _index(rows, key):
    result = {}
    for row in rows:
        identity = row[key]
        if not identity or identity in result:
            raise ValueError(f'missing or duplicate {key}')
        result[identity] = row
    return result


def verify_restore(source, restored, listing):
    """Require exact tenant history, release metadata and deduplicated object bytes."""
    for field in ('schema_version', 'org', 'projects', 'truth_events'):
        if source[field] != restored[field]:
            raise ValueError(f'restored {field} differs')
    releases = _index(source['components'], 'release_id')
    if _index(restored['components'], 'release_id') != releases:
        raise ValueError('release inventory differs')
    visible = releases.copy()
    for event in source['truth_events']:
        if event.get('kind') == 'component.withdrawn':
            pin = event['payload']
            release = visible.pop(pin['release_id'], None)
            if not release or release['digest'] != pin['digest'] or release['visibility'] != 'private':
                raise ValueError('invalid withdrawal')
    if _index(listing, 'release_id') != visible:
        raise ValueError('visible release inventory differs')
    expected = {row['digest'] for row in releases.values()}
    for bundle in (source, restored):
        blobs = _index(bundle['blobs'], 'digest')
        if blobs.keys() != expected:
            raise ValueError('object inventory differs')
        for digest, blob in blobs.items():
            data = base64.b64decode(blob['bytes_base64'], validate=True)
            if hashlib.sha256(data).hexdigest() != digest:
                raise ValueError('object digest mismatch')
    return sorted(expected)
