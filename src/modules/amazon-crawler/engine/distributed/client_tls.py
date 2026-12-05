"""Verified TLS for the Agent's Coordinator and release connections."""
from __future__ import annotations

import os
import ssl
import urllib.request
from functools import lru_cache

import certifi


@lru_cache(maxsize=1)
def agent_tls_context() -> ssl.SSLContext:
    cafile = os.environ.get("SSL_CERT_FILE")
    capath = os.environ.get("SSL_CERT_DIR")
    if cafile or capath:
        return ssl.create_default_context(cafile=cafile or None, capath=capath or None)
    # Load current public roots first. Windows may also cache expired cross-signed
    # intermediates; private roots installed by the operator still need to work.
    context = ssl.create_default_context(cafile=certifi.where())
    context.load_default_certs()
    return context


def open_agent_url(request: urllib.request.Request, *, timeout: float):
    context = agent_tls_context() if request.type == "https" else None
    return urllib.request.urlopen(request, timeout=timeout, context=context)
