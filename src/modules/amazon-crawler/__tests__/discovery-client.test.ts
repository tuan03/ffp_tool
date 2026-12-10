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
