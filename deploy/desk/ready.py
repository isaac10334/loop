"""Check both loopback listeners, not public ingress or authenticated operations."""
import json
import re
import ssl
import sys
from contextlib import closing
from http.client import HTTPConnection, HTTPException


def get(port, path, media_type, host=None):
    with closing(HTTPConnection('127.0.0.1', port, timeout=5)) as conn:
        headers = {}
        if host:
            # Connect locally; verify the origin's certificate and send its exact Host.
            conn.connect()
            conn.sock = ssl.create_default_context().wrap_socket(conn.sock, server_hostname=host)
            headers['Host'] = host
        conn.request('GET', path, headers=headers)
        with conn.getresponse() as response:
            if response.status != 200 or response.headers.get_content_type() != media_type:
                raise ValueError('Unexpected response')
            body = response.read(8193)
            if len(body) > 8192 or response.length:
                raise ValueError('Invalid response length')
            return body


def check(host):
    if len(host) > 253 or not re.fullmatch(r'(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}', host):
        raise ValueError('Expected a DNS name')
    health = json.loads(get(8788, '/healthz', 'application/json'))
    if not (isinstance(health, dict) and health.get('status') == 'ok' and
            health.get('service') == 'loop-cloud' and
            health.get('storage') == {'db': 'postgres', 'blobs': 's3-cas'}):
        raise ValueError('Managed writer not ready')
    if '<title>Loop Cloud · Project desk</title>'.encode() not in get(8791, '/', 'text/html', host):
        raise ValueError('Unexpected desk')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('usage: python3 ready.py DESK_DNS_NAME')
    try:
        check(sys.argv[1])
    except (OSError, HTTPException, ValueError, RecursionError):
        sys.exit('Loop desk not ready')
    print('Loop desk ready')
