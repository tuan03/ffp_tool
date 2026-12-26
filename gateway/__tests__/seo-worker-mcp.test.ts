import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";

import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import { getQueueSchemaSql } from "../custom-gpt-seo/postgres-database";
import { handleSeoAgentHttp } from "../seo-worker/admin-handler";
import {
  handlePerformanceMcp,
  handleWorkerControl,
  handleWorkerHeartbeat,
  handleWorkerMcp,
} from "../seo-worker/mcp-handler";
import { createWorkerMcpServer, getWorkerContracts } from "../seo-worker/mcp-server";
import { createPerformanceMcpServer } from "../seo-worker/performance-mcp-server";
import { SeoWorkerError } from "../seo-worker/protocol";
import { SeoWorkerRepository } from "../seo-worker/repository";
import { createWorkerWorkflow } from "../seo-worker/workflow";
import { createWorkerWorkflowEngine } from "../seo-worker/workflow-engine";

import { createTestEnqueue } from "./seo-v2-fixtures";

test("MCP reports allowlisted identity reasons without leaking rejected analysis", async () => {
  const observed: string[] = [];
  const repository = {
    metrics: { record: async (_token: string, code: string) => { observed.push(code); } },
  } as unknown as SeoWorkerRepository;
  const engine = {
    ...createWorkerWorkflowEngine(repository, { checkSource: async () => undefined }),
    analyzeAndResearch: async () => {
      throw new SeoWorkerError("PRODUCT_IDENTITY_AMBIGUOUS", ["LOW_IDENTITY_CONFIDENCE"]);
    },
  };
  const server = createWorkerMcpServer(repository, engine, "synthetic-token");
  const client = new Client({ name: "diagnostics-test", version: "2.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const response = await client.callTool({
      name: "job_analyze_and_research",
      arguments: {
        workToken: "wk_lease_v1",
        analysis: {
          physicalProductIdentity: "synthetic-private-observation",
          visualEntities: "pattern",
          sceneContext: "plain background",
          identityCandidates: ["rug"],
          excludedSceneEntities: [],
          confidence: 0.59,
          reviewRequired: false,
          typography: { visibleTexts: [], customizationSampleTexts: [], styleSummary: "none" },
          shoppingContext: { targetAudience: [], suitableOccasions: [], useCases: [], buyerIntentKeywords: [] },
          evidence: [{ imageId: "front", observation: "pattern" }],
        },
        keywordSeeds: ["woven rug"],
        taxonomyQueries: ["area rug"],
      },
    });
    assert.equal(response.isError, true);
    assert.match(JSON.stringify(response), /LOW_IDENTITY_CONFIDENCE/);
    assert.doesNotMatch(JSON.stringify(response), /synthetic-private-observation/);
    assert.deepEqual(observed, ["PRODUCT_IDENTITY_AMBIGUOUS"]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("operator token issuance grants permanent all-store access and retains authentication/CSRF checks", async () => {
  const pg = await PGlite.create();
  await pg.exec(getQueueSchemaSql("public"));
  const repository = new SeoWorkerRepository({
    transaction: operation => pg.transaction(tx => operation({
      query: async (sql, values) => ({ rows: (await tx.query<Record<string, unknown>>(sql, values)).rows }),
    })),
  });
  const server = http.createServer((req, res) => {
    void handleSeoAgentHttp(req, res, {
      operator: req.headers.authorization === "Basic test" ? "admin" : undefined,
      hasStore: storeId => ["demo", "second"].includes(storeId),
      listStoreIds: () => ["demo", "second"],
      repository: async () => repository,
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/api/seo-agent/tokens?storeId=demo`;
    const headers = { authorization: "Basic test", "x-ffp-agent": "1", "content-type": "application/json" };
    assert.equal((await fetch(url, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await fetch(url, { method: "POST", headers: { authorization: "Basic test" }, body: "{}" })).status, 403);
    assert.equal((await fetch(url, { method: "POST", headers, body: JSON.stringify({ workerId: "machine", storeIds: ["injected"] }) })).status, 400);
    const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ workerId: "machine" }) });
    assert.equal(response.status, 201);
    const issued = z.object({ token: z.string(), tokenId: z.string() }).parse(await response.json());
    const principal = await repository.identify(issued.token);
    assert.equal(principal.allStores, true);
    assert.equal(principal.expiresAt, null);
    assert.deepEqual(principal.storeIds, []);
    assert.equal((await repository.listAccess("second", 0)).tokens[0]?.allStores, true);
    assert.equal((await repository.listAccess("injected", 0)).total, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pg.close();
  }
});

test("Queue MCP and Performance MCP isolate toolsets by domain, expose no publish/admin tools, and recheck token revocation", async () => {
  const pg = await PGlite.create();
  await pg.exec(getQueueSchemaSql("public"));
  const repository = new SeoWorkerRepository({
    transaction: operation => pg.transaction(tx => operation({
      query: async (sql, values) => ({ rows: (await tx.query<Record<string, unknown>>(sql, values)).rows }),
    })),
  });
  const issued = await repository.issueToken({ storeId: "demo", workerId: "laptop", createdBy: "admin" });
  const engine = createWorkerWorkflowEngine(repository, { checkSource: async () => undefined });
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined });

  const queueServer = createWorkerMcpServer(repository, engine, issued.token);
  const perfServer = createPerformanceMcpServer(repository, issued.token, () => undefined);
  const queueClient = new Client({ name: "queue-test", version: "2.0.0" });
  const perfClient = new Client({ name: "perf-test", version: "2.0.0" });
  const [qLeft, qRight] = InMemoryTransport.createLinkedPair();
  const [pLeft, pRight] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    queueServer.connect(qRight),
    queueClient.connect(qLeft),
    perfServer.connect(pRight),
    perfClient.connect(pLeft),
  ]);

  try {
    const queueTools = (await queueClient.listTools()).tools;
    const perfTools = (await perfClient.listTools()).tools;

    assert.deepEqual(queueTools.map(tool => tool.name), [
      "queue_claim_workspace",
      "job_read_images",
      "job_analyze_and_research",
      "job_inspect_category",
      "job_submit_draft",
      "job_patch_draft",
    ]);
    assert.deepEqual(perfTools.map(tool => tool.name), [
      "audit_worker_status",
      "audit_select_store",
      "get_seo_performance",
      "list_seo_opportunities",
      "get_page_seo_evidence",
      "request_page_inspection",
      "save_seo_recommendation",
      "get_seo_change_history",
    ]);

    assert.ok([...queueTools, ...perfTools].every(tool => !/publish|approve|sync|sql|configure/.test(tool.name)));
    assert.ok(
      queueTools
        .filter(tool => tool.name !== "queue_claim_workspace")
        .every(tool => !Object.hasOwn(tool.inputSchema.properties ?? {}, "storeId")),
    );
    assert.ok(
      perfTools
        .filter(tool => tool.name !== "audit_select_store")
        .every(tool => !Object.hasOwn(tool.inputSchema.properties ?? {}, "storeId")),
    );

    const disabledPerf = await perfClient.callTool({ name: "get_seo_performance", arguments: {} });
    assert.equal(disabledPerf.isError, true);
    assert.match(JSON.stringify(disabledPerf), /SEO_PERFORMANCE_DISABLED/);

    const contracts = getWorkerContracts();
    assert.match(JSON.stringify(contracts.submission), /productSeoTitle/);
    assert.match(JSON.stringify(contracts.analysis), /customizationSampleTexts/);
    assert.match(contracts.rules, /Server-driven FFP SEO Queue Worker/i);

    const status = await perfClient.callTool({ name: "audit_worker_status", arguments: {} });
    assert.notEqual(status.isError, true);
    assert.match(JSON.stringify(status), /demo/);
    assert.match(JSON.stringify(status), /allStores.*true/);

    const enqueue = createTestEnqueue({
      storeId: "demo",
      productId: "123",
      input: { images: [{ id: "front", url: "https://cdn.shopify.com/front.png" }], niche: "blankets" },
    });
    const job = {
      id: "context-job",
      storeId: "demo",
      source: "auto_seo",
      sourceIdentity: "123",
      status: "PENDING",
      input: enqueue.input,
      execution: enqueue.execution,
      original: enqueue.execution.originalSnapshot,
      settings: { provider: "codex_mcp" },
      checkpoints: {},
    };
    await pg.query(
      "INSERT INTO gpt_jobs(id,store_id,dedup,status,payload,created_at,provider) VALUES ('context-job','demo','context','PENDING',$1,1,'codex_mcp')",
      [JSON.stringify(job)],
    );
    await repository.enableStore("demo");
    const { sessionId } = await repository.register(issued.token, "register-context");
    const run = await repository.startRun(issued.token, sessionId, 1, "context-run");
    const claim = await repository.claim(issued.token, sessionId, run.id, "context-claim");
    assert.ok(claim.lease);
    const groundedContext = await workflow.context(issued.token, claim.lease);
    assert.deepEqual(Object.keys(groundedContext.input).sort(), ["images", "niche", "storeProfile"]);
    assert.deepEqual(groundedContext.input.images, [{ id: "front" }]);
    assert.equal(Object.hasOwn(groundedContext, "gsc"), false);

    await repository.revoke("demo", issued.tokenId);
    const revokedQueue = await queueClient.callTool({ name: "queue_claim_workspace", arguments: {} });
    assert.equal(revokedQueue.isError, true);
    assert.match(JSON.stringify(revokedQueue), /TOKEN_REVOKED/);
    assert.equal(JSON.stringify(revokedQueue).includes(issued.token), false);

    const revokedPerf = await perfClient.callTool({ name: "get_seo_performance", arguments: {} });
    assert.equal(revokedPerf.isError, true);
    assert.match(JSON.stringify(revokedPerf), /TOKEN_REVOKED/);
  } finally {
    await queueClient.close();
    await perfClient.close();
    await queueServer.close();
    await perfServer.close();
    await pg.close();
  }
});

test("stateless worker HTTP enforces v2 protocol header, serves heartbeat/control, and rejects revoked credentials", async () => {
  const pg = await PGlite.create();
  await pg.exec(getQueueSchemaSql("public"));
  const repository = new SeoWorkerRepository({
    transaction: operation => pg.transaction(tx => operation({
      query: async (sql, values) => ({ rows: (await tx.query<Record<string, unknown>>(sql, values)).rows }),
    })),
  });
  const token = await repository.issueToken({ storeId: "demo", workerId: "http-worker", createdBy: "admin" });
  await repository.enableStore("demo");
  const engine = createWorkerWorkflowEngine(repository, { checkSource: async () => undefined });
  const workflow = createWorkerWorkflow(repository, { checkSource: async () => undefined });
  const server = http.createServer((req, res) => {
    if (req.url === "/mcp/seo-worker/heartbeat") {
      void handleWorkerHeartbeat(req, res, repository);
      return;
    }
    if (req.url === "/mcp/seo-worker/control") {
      void handleWorkerControl(req, res, repository, workflow);
      return;
    }
    if (req.url === "/mcp/seo-performance") {
      void handlePerformanceMcp(req, res, repository, () => undefined);
      return;
    }
    void handleWorkerMcp(req, res, repository, engine);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    // Retired Python bridge User-Agent receives 410 CLIENT_BRIDGE_RETIRED
    const retiredBridge = await fetch(`${baseUrl}/mcp/seo-worker`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "user-agent": "FFP-SEO-Worker/1.0",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(retiredBridge.status, 410);
    assert.match(await retiredBridge.text(), /CLIENT_BRIDGE_RETIRED/);

    // Explicit legacy protocol header X-FFP-MCP-Protocol: 1 receives 426 CLIENT_UPGRADE_REQUIRED
    const legacyHeader = await fetch(`${baseUrl}/mcp/seo-worker`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "x-ffp-mcp-protocol": "1",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(legacyHeader.status, 426);
    assert.match(await legacyHeader.text(), /CLIENT_UPGRADE_REQUIRED/);

    // Native standard MCP request (zero custom FFP headers) succeeds
    const invokeMcp = () => fetch(`${baseUrl}/mcp/seo-worker`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "queue_claim_workspace", arguments: { targetCount: 1 } } }),
    });
    const response = await invokeMcp();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    assert.match(await response.text(), /QUEUE_EXHAUSTED/);

    // Heartbeat status endpoint returns principal identity
    const heartbeatStatus = await fetch(`${baseUrl}/mcp/seo-worker/heartbeat`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.token}`,
        "content-type": "application/json",
        "x-ffp-mcp-protocol": "2",
      },
      body: JSON.stringify({ action: "status" }),
    });
    assert.equal(heartbeatStatus.status, 200);
    assert.match(await heartbeatStatus.text(), /http-worker/);

    // Control endpoint requires X-FFP-Agent: 1
    const forbiddenControl = await fetch(`${baseUrl}/mcp/seo-worker/control`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.token}`,
        "content-type": "application/json",
        "x-ffp-mcp-protocol": "2",
      },
      body: JSON.stringify({ action: "worker_status" }),
    });
    assert.equal(forbiddenControl.status, 403);

    const allowedControl = await fetch(`${baseUrl}/mcp/seo-worker/control`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.token}`,
        "content-type": "application/json",
        "x-ffp-mcp-protocol": "2",
        "x-ffp-agent": "1",
      },
      body: JSON.stringify({ action: "worker_status" }),
    });
    assert.equal(allowedControl.status, 200);
    assert.match(await allowedControl.text(), /http-worker/);

    // Expired and revoked tokens return 401
    await pg.query("UPDATE seo_worker_tokens SET created_at=0,expires_at=1,is_permanent=false WHERE id=$1", [token.tokenId]);
    assert.equal((await invokeMcp()).status, 401);
    assert.equal((await pg.query<{ kind: string }>("SELECT kind FROM seo_worker_metric_events WHERE store_id='demo'")).rows[0]?.kind, "TOKEN_EXPIRED");
    await repository.revoke("demo", token.tokenId);
    assert.equal((await invokeMcp()).status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pg.close();
  }
});
