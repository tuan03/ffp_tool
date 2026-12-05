import os
import ssl
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from engine.distributed import AGENT_VERSION
from engine.distributed.client_credentials import credential_request
from engine.distributed.client_tls import agent_tls_context, open_agent_url


class AgentTlsTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temporary = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        root = Path(temporary.name)
        key = ec.generate_private_key(ec.SECP256R1())
        subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
        now = datetime.now(timezone.utc)
        certificate = (x509.CertificateBuilder().subject_name(subject).issuer_name(subject)
                       .public_key(key.public_key()).serial_number(1)
                       .not_valid_before(now - timedelta(days=1)).not_valid_after(now + timedelta(days=2))
                       .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
                       .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), critical=False)
                       .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
                       .add_extension(x509.KeyUsage(True, False, False, False, False, True, False, False, False), critical=True)
                       .sign(key, hashes.SHA256()))
        cls.ca = root / "fixture.pem"
        cls.ca.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
        key_path = root / "server.key"
        key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                               serialization.NoEncryption()))

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(self.headers.get("User-Agent", "").encode())

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.addClassCleanup(server.server_close)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cls.ca, key_path)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(server.shutdown)
        cls.port = server.server_port

    def setUp(self):
        environment = patch.dict(os.environ, {"no_proxy": "localhost,127.0.0.1"})
        environment.start()
        self.addCleanup(environment.stop)
        os.environ.pop("SSL_CERT_FILE", None)
        os.environ.pop("SSL_CERT_DIR", None)
        agent_tls_context.cache_clear()
        self.addCleanup(agent_tls_context.cache_clear)

    def request(self, hostname="localhost"):
        return urllib.request.Request(f"https://{hostname}:{self.port}/")

    def test_bundled_ca_verifies_https_and_enrollment_without_global_configuration(self):
        with patch("certifi.where", return_value=str(self.ca)):
            context = agent_tls_context()
            self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
            self.assertTrue(context.check_hostname)
            with open_agent_url(self.request(), timeout=3) as response:
                self.assertEqual(response.status, 200)
            with credential_request(self.request()) as response:
                self.assertEqual(response.read().decode(), f"FFP-Amazon-Crawler-Agent/{AGENT_VERSION}")
            with self.assertRaises(urllib.error.URLError):
                open_agent_url(self.request("127.0.0.1"), timeout=3)
        self.assertNotIn("SSL_CERT_FILE", os.environ)

    def test_unknown_ca_is_rejected_and_operator_ca_is_honored(self):
        with self.assertRaises(urllib.error.URLError) as rejected:
            open_agent_url(self.request(), timeout=3)
        self.assertIsInstance(rejected.exception.reason, ssl.SSLCertVerificationError)
        agent_tls_context.cache_clear()
        with patch.dict(os.environ, {"SSL_CERT_FILE": str(self.ca)}), patch("certifi.where", side_effect=AssertionError):
            with open_agent_url(self.request(), timeout=3) as response:
                self.assertEqual(response.status, 200)
