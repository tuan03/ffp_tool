import assert from "node:assert/strict";
import test from "node:test";

import { parseProxyInput, previewShopifyDomain } from "../utils/store-form-helpers";

test("parseProxyInput splits host:port:user:pass including colons inside password", () => {
  const parsed = parseProxyInput("45.134.95.39:53758:qGYXuox0XookjQ4:sec:ret123");
  assert.deepEqual(parsed, {
    url: "http://45.134.95.39:53758",
    username: "qGYXuox0XookjQ4",
    password: "sec:ret123",
    didSplitCredentials: true,
  });
});

test("parseProxyInput splits URL-embedded credentials with or without scheme", () => {
  assert.deepEqual(parseProxyInput("http://user1:pass1@10.0.0.1:8080"), {
    url: "http://10.0.0.1:8080",
    username: "user1",
    password: "pass1",
    didSplitCredentials: true,
  });
  assert.deepEqual(parseProxyInput("user2:pass2@proxy.example.com:3128"), {
    url: "http://proxy.example.com:3128",
    username: "user2",
    password: "pass2",
    didSplitCredentials: true,
  });
});

test("parseProxyInput normalizes bare host:port and rejects malformed inputs", () => {
  assert.deepEqual(parseProxyInput("45.134.95.39:53758"), {
    url: "http://45.134.95.39:53758",
    didSplitCredentials: false,
  });
  assert.equal(parseProxyInput("not a proxy"), null);
  assert.equal(parseProxyInput("45.134.95.39:99999"), null);
});

test("previewShopifyDomain normalizes admin URLs, handles, and myshopify domains", () => {
  assert.deepEqual(previewShopifyDomain("https://admin.shopify.com/store/f4hgwc-hu/products"), {
    normalized: "f4hgwc-hu.myshopify.com",
    handle: "f4hgwc-hu",
  });
  assert.deepEqual(previewShopifyDomain("dizzy"), {
    normalized: "dizzy.myshopify.com",
    handle: "dizzy",
  });
  assert.deepEqual(previewShopifyDomain("https://PreAureum.myshopify.com/"), {
    normalized: "preaureum.myshopify.com",
    handle: "preaureum",
  });
  assert.equal(previewShopifyDomain("https://admin.shopify.com"), null);
  assert.equal(previewShopifyDomain("custom-domain.com"), null);
});
