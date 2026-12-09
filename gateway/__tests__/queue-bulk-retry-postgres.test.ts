import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { DatabaseSync } from "node:sqlite";

import { PostgresCustomGptQueue } from "../custom-gpt-seo/postgres-queue";
import { CustomGptQueue } from "../custom-gpt-seo/queue";
import { PostgresQueueDatabase, getQueueSchemaSql, translateQueueSql } from "../custom-gpt-seo/postgres-database";
import { SeoWorkerRepository } from "../seo-worker/repository";
import { createTestEnqueue } from "./seo-v2-fixtures";

test("PostgreSQL bulk retry fences active workers, completed reviews, archives and idempotent replay", async context => {
  const db = await PGlite.create();
  const sqlite = new DatabaseSync(":memory:");
  const queue = new PostgresCustomGptQueue({ databaseUrl: "postgresql://test:test@127.0.0.1/unused" });
  type Query = (sql: string, values?: readonly unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  const read: Query = async (sql, values) => db.query<Record<string, unknown>>(sql, [...(values ?? [])]);
  let currentQuery: Query | null = null;
  async function transaction<T>(operation: () => Promise<T>): Promise<T> {
    if (currentQuery) return operation();
    return db.transaction(async tx => {
      currentQuery = async (sql, values) => tx.query<Record<string, unknown>>(sql, [...(values ?? [])]);
      try { return await operation(); } finally { currentQuery = null; }
    });
  }
  context.mock.method(PostgresQueueDatabase.prototype, "transaction", transaction);
  context.mock.method(PostgresQueueDatabase.prototype, "prepare", (sql: string) => ({
    get: async (...values: unknown[]) => (await (currentQuery ?? read)(translateQueueSql(sql, "public"), values)).rows[0],
    all: async (...values: unknown[]) => (await (currentQuery ?? read)(translateQueueSql(sql, "public"), values)).rows,
    run: async (...values: unknown[]) => { await (currentQuery ?? read)(translateQueueSql(sql, "public"), values); return { changes: 1 }; },
  }));
  Object.defineProperty(queue, "workers", { value: new SeoWorkerRepository({ transaction: operation => transaction(() => operation({ query: (sql, values) => (currentQuery ?? read)(sql, values) })) }) });
  try {
    await db.exec(getQueueSchemaSql("public"));
    const seed = new CustomGptQueue(sqlite).enqueue(createTestEnqueue({ storeId: "sample" }));
    for (const id of ["blocked", "claimed", "review", "archived", "assigned"]) {
      const status = id === "review" ? "REVIEW_READY" : "PENDING";
      const payload = { ...seed, id, status, ...(id === "archived" ? { queueArchivedAt: 1 } : {}) };
      await db.query("INSERT INTO gpt_jobs(id,store_id,dedup,status,payload,created_at) VALUES($1,'sample',$1,$2,$3,1)", [id, status, JSON.stringify(payload)]);
      await db.query("INSERT INTO seo_worker_jobs(job_id,store_id,product_key,state,updated_at,lease_version) VALUES($1,'sample',$1,'BLOCKED',1,7)", [id]);
    }
    assert.ok((await queue.retryCandidates("sample")).includes("claimed"));
    await db.exec("CREATE TABLE seo_cli_reservations(store text,job_id text,batch_id text,PRIMARY KEY(store,job_id)); INSERT INTO seo_cli_reservations VALUES ('sample','assigned','owner-batch')");
    assert.ok(!(await queue.retryCandidates("sample")).includes("assigned"));
    assert.equal((await queue.retrySafely("sample", "assigned", "operator")).status, "skipped");
    await assert.rejects(queue.retry("sample", "assigned"), /JOB_RESERVED_BY_OTHER/);
    assert.equal((await queue.retrySafely("sample", "assigned", "owner-batch", "owner-batch")).status, "retried");
    await db.exec("UPDATE seo_worker_jobs SET state='PROCESSING',lease_id='active-lease' WHERE job_id='claimed'");
    for (const id of ["claimed", "review", "archived", "missing"]) assert.equal((await queue.retrySafely("sample", id, "run")).status, "skipped");
    assert.equal((await queue.retrySafely("other", "blocked", "run")).status, "skipped");
    assert.equal((await queue.retrySafely("sample", "blocked", "run")).status, "retried");
    assert.deepEqual((await db.query("SELECT state,lease_version FROM seo_worker_jobs WHERE job_id='blocked'")).rows[0], { state: "READY", lease_version: 7 });
    await db.exec("UPDATE seo_worker_jobs SET state='BLOCKED' WHERE job_id='blocked'");
    assert.equal((await queue.retrySafely("sample", "blocked", "run")).status, "retried");
    assert.equal((await db.query<{ state: string }>("SELECT state FROM seo_worker_jobs WHERE job_id='blocked'")).rows[0].state, "BLOCKED");
  } finally { await queue.close(); await db.close(); sqlite.close(); }
});

test("PostgreSQL clearQueue executes selective, filtered, and cancelReadyReviews deletions cleanly against PostgreSQL", async context => {
  const db = await PGlite.create();
  const sqlite = new DatabaseSync(":memory:");
  const queue = new PostgresCustomGptQueue({ databaseUrl: "postgresql://test:test@127.0.0.1/unused" }, () => 1_000_000);
  type Query = (sql: string, values?: readonly unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;
  const read: Query = async (sql, values) => db.query<Record<string, unknown>>(sql, [...(values ?? [])]);
  let currentQuery: Query | null = null;
  async function transaction<T>(operation: () => Promise<T>): Promise<T> {
    if (currentQuery) return operation();
    return db.transaction(async tx => {
      currentQuery = async (sql, values) => tx.query<Record<string, unknown>>(sql, [...(values ?? [])]);
      try { return await operation(); } finally { currentQuery = null; }
    });
  }
  context.mock.method(PostgresQueueDatabase.prototype, "transaction", transaction);
  context.mock.method(PostgresQueueDatabase.prototype, "prepare", (sql: string) => ({
    get: async (...values: unknown[]) => (await (currentQuery ?? read)(translateQueueSql(sql, "public"), values)).rows[0],
    all: async (...values: unknown[]) => (await (currentQuery ?? read)(translateQueueSql(sql, "public"), values)).rows,
    run: async (...values: unknown[]) => { await (currentQuery ?? read)(translateQueueSql(sql, "public"), values); return { changes: 1 }; },
  }));
  try {
    await db.exec(getQueueSchemaSql("public"));
    const seed = new CustomGptQueue(sqlite).enqueue(createTestEnqueue({ storeId: "sample" }));
    const entries = [
      { id: "pending-del", status: "PENDING", provider: "codex_mcp", workerState: "READY", leaseId: null, expiresAt: null },
      { id: "pending-keep", status: "PENDING", provider: "codex_mcp", workerState: "READY", leaseId: null, expiresAt: null },
      { id: "blocked-del", status: "PENDING", provider: "codex_mcp", workerState: "BLOCKED", leaseId: null, expiresAt: null },
      { id: "active-keep", status: "IN_PROGRESS", provider: "codex_mcp", workerState: "PROCESSING", leaseId: "lease-1", expiresAt: 2_000_000 },
      { id: "ready-cancel", status: "REVIEW_READY", provider: "codex_mcp", workerState: "READY", leaseId: null, expiresAt: null },
      { id: "ready-synced", status: "REVIEW_READY", provider: "codex_mcp", workerState: "READY", leaseId: null, expiresAt: null },
    ] as const;
    for (const entry of entries) {
      const payload = { ...seed, id: entry.id, status: entry.status, settings: { ...seed.settings, provider: entry.provider } };
      await db.query("INSERT INTO gpt_jobs(id,store_id,dedup,status,payload,created_at,provider) VALUES($1,'sample',$1,$2,$3,1,$4)", [entry.id, entry.status, JSON.stringify(payload), entry.provider]);
      await db.query("INSERT INTO seo_worker_jobs(job_id,store_id,product_key,state,lease_id,expires_at,updated_at) VALUES($1,'sample',$1,$2,$3,$4,1)", [entry.id, entry.workerState, entry.leaseId, entry.expiresAt]);
    }
    await db.query("INSERT INTO gpt_sync(job_id,token,status) VALUES('ready-synced','tok-1','SYNCED')");

    // 1. Single-row cancel of unsynced REVIEW_READY cancels job & clears pipeline_active
    assert.deepEqual(await queue.clearQueue("sample", { jobIds: ["ready-cancel"], cancelReadyReviews: true }), {
      cleared: 1, archived: 0, preservedActive: 0, preservedFailed: 0,
    });
    assert.deepEqual(
      (await db.query<{ status: string }>("SELECT status FROM gpt_jobs WHERE id='ready-cancel'")).rows[0],
      { status: "CANCELLED" },
    );
    assert.deepEqual(
      (await db.query<{ state: string; pipeline_active: boolean }>("SELECT state,pipeline_active FROM seo_worker_jobs WHERE job_id='ready-cancel'")).rows[0],
      { state: "CANCELLED", pipeline_active: false },
    );

    // 2. Single-row delete of SYNCED REVIEW_READY archives it instead of cancelling
    assert.deepEqual(await queue.clearQueue("sample", { jobIds: ["ready-synced"], cancelReadyReviews: true }), {
      cleared: 0, archived: 1, preservedActive: 0, preservedFailed: 0,
    });
    assert.equal((await db.query<{ status: string }>("SELECT status FROM gpt_jobs WHERE id='ready-synced'")).rows[0].status, "REVIEW_READY");

    // 3. Filtered delete by attention status catches worker-projected BLOCKED job (effective status WAITING_INPUT)
    assert.deepEqual(await queue.clearQueue("sample", { statuses: ["WAITING_INPUT", "NEEDS_CHANGES", "FAILED"], cancelReadyReviews: true }), {
      cleared: 1, archived: 0, preservedActive: 0, preservedFailed: 0,
    });
    assert.equal((await db.query<{ status: string }>("SELECT status FROM gpt_jobs WHERE id='blocked-del'")).rows[0].status, "CANCELLED");

    // 4. Filtered delete of remaining queue respects excludeJobIds and preserves active worker lease
    assert.deepEqual(await queue.clearQueue("sample", { excludeJobIds: ["pending-keep"], cancelReadyReviews: true }), {
      cleared: 1, archived: 0, preservedActive: 1, preservedFailed: 0,
    });
    assert.equal((await db.query<{ status: string }>("SELECT status FROM gpt_jobs WHERE id='pending-del'")).rows[0].status, "CANCELLED");
    assert.equal((await db.query<{ status: string }>("SELECT status FROM gpt_jobs WHERE id='pending-keep'")).rows[0].status, "PENDING");
    assert.equal((await db.query<{ status: string }>("SELECT status FROM gpt_jobs WHERE id='active-keep'")).rows[0].status, "IN_PROGRESS");
  } finally { await queue.close(); await db.close(); sqlite.close(); }
});
