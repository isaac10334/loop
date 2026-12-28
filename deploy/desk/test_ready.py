import json
import ssl
import unittest
from unittest.mock import MagicMock, call, patch

import ready

HOST = 'desk.example.org'
HEALTH = {'service': 'loop-cloud', 'status': 'ok', 'storage': {'db': 'postgres', 'blobs': 's3-cas'}}


def response(media, body, status=200):
    result = MagicMock(status=status, length=0)
    result.headers.get_content_type.return_value = media
    result.read.return_value = body
    result.__enter__.return_value = result
    return result


class Readiness(unittest.TestCase):
    def setUp(self):
        self.http = self.enterContext(patch.object(ready, 'HTTPConnection'))
        self.tls = self.enterContext(patch.object(ready.ssl, 'create_default_context')).return_value
        self.writer, self.desk = MagicMock(), MagicMock()
        self.http.side_effect = [self.writer, self.desk]
        self.writer.getresponse.return_value = response('application/json', json.dumps(HEALTH).encode())
        self.desk.getresponse.return_value = response('text/html', '<title>Loop Cloud · Project desk</title>'.encode())

    def test_local_gets_with_public_tls_identity(self):
        sock = self.desk.sock
        ready.check(HOST)
        self.assertEqual(self.http.call_args_list, [call('127.0.0.1', port, timeout=5) for port in (8788, 8791)])
        self.writer.request.assert_called_once_with('GET', '/healthz', headers={})
        self.tls.wrap_socket.assert_called_once_with(sock, server_hostname=HOST)
        self.assertIs(self.desk.sock, self.tls.wrap_socket.return_value)
        self.desk.request.assert_called_once_with('GET', '/', headers={'Host': HOST})

    def test_reject_unhealthy_or_non_managed_writer(self):
        for health in [None, {}, dict(HEALTH, status='error'), dict(HEALTH, service='other'),
                       dict(HEALTH, storage={'db': 'sqlite', 'blobs': 's3-cas'}),
                       dict(HEALTH, storage={'db': 'postgres', 'blobs': 'local'})]:
            with self.subTest(health=health), patch.object(ready, 'get', return_value=json.dumps(health)) as get:
                with self.assertRaises(ValueError):
                    ready.check(HOST)
                get.assert_called_once()

    def test_no_redirect(self):
        self.writer.getresponse.return_value.status = 302
        with self.assertRaises(ValueError):
            ready.check(HOST)
        self.desk.request.assert_not_called()

    def test_tls_failure_never_falls_back(self):
        self.tls.wrap_socket.side_effect = ssl.SSLCertVerificationError()
        with self.assertRaises(ssl.SSLCertVerificationError):
            ready.check(HOST)
        self.desk.request.assert_not_called()

    def test_wrong_page(self):
        self.desk.getresponse.return_value.read.return_value = b'other service'
        with self.assertRaises(ValueError):
            ready.check(HOST)

    def test_host_not_url(self):
        with self.assertRaises(ValueError):
            ready.check('https://desk.example.org:8791')
        self.http.assert_not_called()


if __name__ == '__main__':
    unittest.main()
