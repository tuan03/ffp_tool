import assert from "node:assert/strict";
import test from "node:test";

import { createDiscoveryClient } from "../discovery-client";

test("discovery client validates multi-lane machines and forwards selected CLI runner", async () => {
  const requests: { url: string; method: string; body: unknown }[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });
    if (method === "POST" && url.endsWith("/jeminise")) {
      return new Response(JSON.stringify({ id: "run-123" }), { status: 200 });
    }
    if (method === "POST" && url.endsWith("/jeminise/run-123")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(JSON.stringify({
      niche: "leather handbag",
      agents: { "agent-1": { agy: ["gemini-model"], codex: ["gpt-5"] } },
      machines: [
        {
          id: "agent-1",
          name: "Local SEO CLI",
          runner: "agy",
          model: "gemini-model",
          effort: "low",
          reason: "",
          lanes: [
            { runner: "agy", model: "gemini-model", effort: "low", reason: "" },
            { runner: "codex", model: "gpt-5", effort: "medium", reason: "" },
          ],
        },
      ],
      runs: [],
      run: null,
      rows: [],
    }), { status: 200 });
  };

  const client = createDiscoveryClient("http://127.0.0.1:3011", transport);
  const snapshot = await client.read("jeminise", "", new AbortController().signal);
  assert.equal(snapshot.machines?.[0]?.lanes?.length, 2);
  assert.equal(snapshot.machines?.[0]?.lanes?.[0]?.runner, "agy");
  assert.equal(snapshot.machines?.[0]?.lanes?.[1]?.runner, "codex");

  const runId = await client.start("jeminise", {
    agent: "agent-1",
    runner: "codex",
    keyword: "christmas leather handbag",
    target: 25,
  });
  assert.equal(runId, "run-123");
  assert.deepEqual(requests[1]?.body, {
    agent: "agent-1",
    runner: "codex",
    keyword: "christmas leather handbag",
    target: 25,
  });

  await client.update("jeminise", "run-123", "resume", [], "agent-1", "agy");
  assert.deepEqual(requests[2]?.body, {
    action: "resume",
    asins: [],
    agent: "agent-1",
    runner: "agy",
  });
});

test("discovery client rejects malformed lane payloads", async () => {
  const transport: typeof fetch = async () =>
    new Response(JSON.stringify({
      niche: "rug",
      agents: {},
      machines: [
        {
          id: "agent-1",
          name: "Broken Machine",
          runner: "agy",
          model: "gemini-model",
          effort: null,
          reason: "",
          lanes: [{ runner: "invalid-cli", model: "x", effort: null, reason: "" }],
        },
      ],
      runs: [],
      run: null,
      rows: [],
    }), { status: 200 });

  const client = createDiscoveryClient("http://127.0.0.1:3011", transport);
  await assert.rejects(
    () => client.read("capozen", "", new AbortController().signal),
    /Server trả danh sách tìm ASIN không hợp lệ/,
  );
});

test("discovery client loads shopify seeds and starts similar_from_seeds runs", async () => {
  const requests: { url: string; method: string; body: unknown }[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({ url, method, body });
    if (url.includes("/shopify-seeds")) {
      return new Response(JSON.stringify({
        collections: [{ id: "gid://shopify/Collection/1", title: "Christmas Handbags" }],
        totalMatched: 15,
        excludedCount: 3,
        availableCount: 12,
        seeds: [
          {
            asin: "B09V1829G2",
            title: "Christmas Leather Handbag",
            status: "ACTIVE",
            adminUrl: "https://store.myshopify.com/admin/products/1",
          },
        ],
      }), { status: 200 });
    }
    if (method === "POST") {
      return new Response(JSON.stringify({ id: "run-sim-1" }), { status: 200 });
    }
    return new Response(JSON.stringify({
      niche: "leather handbag",
      agents: { "agent-1": { agy: ["gemini-model"] } },
      machines: [
        {
          id: "agent-1",
          name: "Local PC",
          runner: "agy",
          model: "gemini-model",
          effort: null,
          reason: "",
          similarDiscovery: true,
        },
      ],
      runs: [{ id: "run-sim-1", created: 1700000000, request: "Tương tự Shopify" }],
      run: {
        id: "run-sim-1",
        agent: "agent-1",
        status: "running",
        runner: "agy",
        model: "gemini-model",
        niche: "leather handbag",
        request: "Tương tự Shopify",
        pages: 2,
        page: 1,
        index: 0,
        queries: [],
        collections: ["Christmas Handbags"],
        reason: "",
        mode: "similar_from_seeds",
        seedsExpanded: 1,
        seedQueueCount: 4,
        currentSeedAsin: "B09V1829G2",
        lastSourceKind: "similar",
        lastSeedAsin: "B09V1829G2",
      },
      rows: [
        {
          asin: "B0DZ1T7KJF",
          title: "Similar Leather Handbag",
          fit: "match",
          image: "https://m.media-amazon.com/a.jpg",
          collection: "Christmas Handbags",
          keywords: ["similar:B09V1829G2"],
          status: "missing",
          decision: "",
          history: [],
          foundVia: "similar",
          seedAsin: "B09V1829G2",
          carousel: "also_viewed",
        },
      ],
    }), { status: 200 });
  };

  const client = createDiscoveryClient("http://127.0.0.1:3011", transport);
  const preview = await client.shopifySeeds(
    "preaureum",
    { collectionId: "gid://shopify/Collection/1", query: "christmas", status: "ACTIVE", limit: 10 },
    new AbortController().signal,
  );
  assert.equal(preview.totalMatched, 15);
  assert.equal(preview.excludedCount, 3);
  assert.equal(preview.seeds[0]?.asin, "B09V1829G2");
  assert.match(requests[0]?.url ?? "", /collectionId=gid%3A%2F%2Fshopify%2FCollection%2F1/);

  const runId = await client.start("preaureum", {
    agent: "agent-1",
    mode: "similar_from_seeds",
    seedSource: "shopify",
    seedCollection: "gid://shopify/Collection/1",
    seedFilter: "christmas",
    seedStatus: "ACTIVE",
    seedLimit: 10,
    target: 30,
  });
  assert.equal(runId, "run-sim-1");

  const snap = await client.read("preaureum", "run-sim-1", new AbortController().signal);
  assert.equal(snap.machines?.[0]?.similarDiscovery, true);
  assert.equal(snap.run?.mode, "similar_from_seeds");
  assert.equal(snap.run?.seedsExpanded, 1);
  assert.equal(snap.rows[0]?.foundVia, "similar");
  assert.equal(snap.rows[0]?.seedAsin, "B09V1829G2");
});

test("Etsy discovery keeps long listing IDs as strings and scopes reads by source", async () => {
  const listingId = "12345678901234567890";
  const client = createDiscoveryClient("", async input => {
    assert.match(String(input), /sourcePlatform=etsy/);
    return Response.json({ niche: "", agents: {}, runs: [], run: null, rows: [{
      listingId, asin: listingId, title: "Handbag", collection: "", decision: "", image: "",
      history: [], keywords: [], status: "missing", priceUsd: 20, personalizable: true,
    }] });
  });
  const snapshot = await client.read("test", "", new AbortController().signal, "etsy");
  assert.equal(snapshot.rows[0].listingId, listingId);
});
