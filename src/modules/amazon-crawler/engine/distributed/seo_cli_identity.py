"""Pin Windows SEO permissions to the signing key of the approved installation."""
import base64
import binascii
import os
import uuid
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from .client_credentials import protect_secret, unprotect_secret


def prove(directory, challenge):
    if os.name != "nt" or not challenge:
        return {}
    path = directory / "seo-cli-identity.dpapi"
    try:
        if not path.is_file():
            private = Ed25519PrivateKey.generate()
            temp = path.with_suffix(".tmp")
            temp.write_bytes(protect_secret(private.private_bytes_raw()))
            temp.replace(path)
        private = Ed25519PrivateKey.from_private_bytes(unprotect_secret(path.read_bytes()))
        return {"key": base64.b64encode(private.public_key().public_bytes_raw()).decode(),
                "signature": base64.b64encode(private.sign(uuid.UUID(challenge).bytes)).decode()}
    except (OSError, ValueError):
        return {}


def verified_key(challenge, proof):
    if not isinstance(proof, dict):
        return ""
    try:
        key, signature = proof["key"], proof["signature"]
        if not isinstance(key, str) or not isinstance(signature, str) or len(key) != 44 or len(signature) != 88:
            return ""
        Ed25519PublicKey.from_public_bytes(base64.b64decode(key, validate=True)).verify(
            base64.b64decode(signature, validate=True), uuid.UUID(challenge).bytes)
        return key
    except (KeyError, ValueError, InvalidSignature, binascii.Error):
        return ""
