import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";

import { initAutoSeoDbSchema } from "../auto-seo-db";
import {
  handleAutoSeoEligibilityHttpRequest,
  handleAutoSeoRun,
} from "../auto-seo-handler";
import {
  AutoSeoEligibilityValidationError,
  getAutoSeoEligibility,
  getAutoSeoEligibilityFromRepositories,
  validateAutoSeoEligibilityRequest,
} from "../auto-seo-eligibility";
import {
  calculateAutoSeoInputHash,
  normalizeAutoSeoHashInput,
} from "../auto-seo-input-hash";
import type { AutoSeoProductPayload } from "../seo-content";
import { CustomGptQueue } from "../custom-gpt-seo/queue";
import { createTestEnqueue } from "./seo-v2-fixtures";

function createProduct(
  overrides: Partial<AutoSeoProductPayload> = {},
): AutoSeoProductPayload {
  return {
    id: "gid://shopify/Product/100",
    storeId: "capozen",
    title: "  Personalized Family Rug  ",
    handle: " personalized-family-rug ",
    description: "Family rug",
    descriptionHtml: "<p>Family rug</p>",
    status: "ACTIVE",
    vendor: "FFP",
    productType: "Rug",
    tags: ["family", "gift"],
    onlineStoreUrl: "https://example.com/products/personalized-family-rug",
    featuredImage: {
      id: "featured",
      url: "https://cdn.example.com/featured.jpg",
      altText: "Family rug",
      width: 1200,
      height: 1200,
    },
    images: [
      {
        id: "image-2",
        url: "https://cdn.example.com/back.jpg",
        altText: "Back",
        position: 2,
      },
      {
        id: "image-1",
        url: "https://cdn.example.com/front.jpg",
        altText: "Front",
        position: 1,
      },
    ],
    variants: [
      {
        id: "variant-2",
        title: "Large",
        price: "59.00",
        inventoryQuantity: 4,
      },
      {
        id: "variant-1",
        title: "Small",
        price: "39.00",
        inventoryQuantity: 8,
      },
    ],
    seo: {
      title: "Family Rug",
      description: "A personalized family rug.",
    },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-09-30T00:00:00Z",
    hasMoreImages: false,
    hasMoreVariants: false,
    ...overrides,
  };
}

test("SEO input hash is stable for equivalent tag, image, and variant ordering", () => {
  const original = createProduct();
  const reordered = createProduct({
    tags: [" gift ", "family", "family"],
    images: [...(original.images ?? [])].reverse(),
    variants: [...(original.variants ?? [])].reverse(),
  });

  assert.equal(calculateAutoSeoInputHash(original), calculateAutoSeoInputHash(reordered));
  assert.deepEqual(normalizeAutoSeoHashInput(original), normalizeAutoSeoHashInput(reordered));
});

test("SEO input hash changes when grounded SEO source content changes", () => {
  const original = createProduct();
  const changedProducts: readonly AutoSeoProductPayload[] = [
    createProduct({ title: "Updated family rug" }),
    createProduct({ descriptionHtml: "<p>Updated description</p>" }),
    createProduct({ seo: { title: "Updated SEO", description: "A personalized family rug." } }),
    createProduct({ vendor: "Updated vendor" }),
    createProduct({ collections: [{ id: "gid://shopify/Collection/1", title: "Christmas" }] }),
    createProduct({ images: [{ id: "image-1", url: "https://cdn.example.com/new.jpg" }] }),
    createProduct({ variants: [{ id: "variant-1", title: "Small", price: "49.00" }] }),
  ];

  for (const changed of changedProducts) {
    assert.notEqual(calculateAutoSeoInputHash(original), calculateAutoSeoInputHash(changed));
  }
});

test("SEO input hash ignores volatile timestamps, store metadata, pagination flags, and inventory", () => {
  const original = createProduct();
  const changedVolatileFields = createProduct({
    storeId: "another-store",
    createdAt: "2026-02-02T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    hasMoreImages: true,
    hasMoreVariants: true,
    variants: [
      { id: "variant-2", title: "Large", price: "59.00", inventoryQuantity: 999 },
      { id: "variant-1", title: "Small", price: "39.00", inventoryQuantity: 0 },
    ],
  });

  assert.equal(
    calculateAutoSeoInputHash(original),
    calculateAutoSeoInputHash(changedVolatileFields),
  );
});

test("auto SEO schema creates the SEO input hash column and lookup index idempotently", () => {
  const db = new DatabaseSync(":memory:");

  initAutoSeoDbSchema(db);
  initAutoSeoDbSchema(db);

  const columns = db.prepare("PRAGMA table_info(auto_seo_product_backups)").all();
  const indexes = db.prepare("PRAGMA index_list(auto_seo_product_backups)").all();
  assert.ok(columns.some((column) => column.name === "seo_input_sha256"));
  assert.ok(indexes.some((index) => index.name === "idx_auto_seo_store_product_input"));
  db.close();
});

test("auto SEO schema migrates a legacy backup table without an SEO input hash", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE auto_seo_product_backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      backup_id TEXT NOT NULL UNIQUE,
      workflow_id TEXT NOT NULL,
      store_id TEXT NOT NULL,
      shop_domain TEXT NOT NULL,
      product_id TEXT NOT NULL,
      product_handle TEXT NOT NULL,
      product_title TEXT NOT NULL,
      shopify_updated_at TEXT,
      snapshot_json TEXT NOT NULL,
      snapshot_sha256 TEXT NOT NULL,
      downstream_status TEXT NOT NULL,
      downstream_http_status INTEGER,
      downstream_error TEXT,
      downstream_sent_at TEXT,
      created_at TEXT NOT NULL
    );
  `);

  initAutoSeoDbSchema(db);

  const columns = db.prepare("PRAGMA table_info(auto_seo_product_backups)").all();
  assert.ok(columns.some((column) => column.name === "seo_input_sha256"));
  db.close();
});

function insertBackup(
  db: DatabaseSync,
  values: {
    readonly backupId: string;
    readonly storeId?: string;
    readonly productId: string;
    readonly updatedAt?: string | null;
    readonly inputHash?: string | null;
    readonly status: "NOT_SENT" | "SENT" | "FAILED";
    readonly createdAt?: string;
  },
): void {
  db.prepare(`
    INSERT INTO auto_seo_product_backups (
      backup_id, workflow_id, store_id, shop_domain, product_id,
      product_handle, product_title, shopify_updated_at, snapshot_json,
      snapshot_sha256, seo_input_sha256, downstream_status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', 'snapshot', ?, ?, ?)
  `).run(
    values.backupId,
    `workflow-${values.backupId}`,
    values.storeId ?? "capozen",
    "capozen.myshopify.com",
    values.productId,
    `handle-${values.productId}`,
    `Product ${values.productId}`,
    values.updatedAt ?? null,
    values.inputHash ?? null,
    values.status,
    values.createdAt ?? "2026-09-30T00:00:00.000Z",
  );
}

test("eligibility validation accepts 5000 summaries and rejects invalid, duplicate, or excessive input", () => {
  const products = Array.from({ length: 5_000 }, (_, index) => ({
    productId: `product-${index}`,
    updatedAt: "2026-10-01T00:00:00Z",
  }));

  assert.equal(validateAutoSeoEligibilityRequest({ storeId: "capozen", products }).products.length, 5_000);
  for (const invalid of [
    { storeId: "", products: [{ productId: "one" }] },
    { storeId: "capozen", products: [] },
    { storeId: "capozen", products: [{ productId: "one" }, { productId: "one" }] },
    { storeId: "capozen", products: [...products, { productId: "overflow" }] },
  ]) {
    assert.throws(
      () => validateAutoSeoEligibilityRequest(invalid),
      (error: unknown) => error instanceof AutoSeoEligibilityValidationError,
    );
  }
});

test("eligibility classifies never processed, retry, changed, current, and legacy products", () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const queue = new CustomGptQueue(db);
  insertBackup(db, {
    backupId: "failed",
    productId: "retry",
    status: "FAILED",
    updatedAt: "2026-09-20T00:00:00Z",
    inputHash: "retry-hash",
  });
  insertBackup(db, {
    backupId: "changed",
    productId: "changed",
    status: "SENT",
    updatedAt: "2026-09-20T00:00:00Z",
    inputHash: "changed-hash",
  });
  insertBackup(db, {
    backupId: "current",
    productId: "current",
    status: "SENT",
    updatedAt: "2026-09-30T00:00:00Z",
    inputHash: "current-hash",
  });
  insertBackup(db, {
    backupId: "legacy",
    productId: "legacy",
    status: "SENT",
    updatedAt: "2026-09-30T00:00:00Z",
    inputHash: null,
  });

  const response = getAutoSeoEligibility(db, {
    storeId: "capozen",
    products: [
      { productId: "new", updatedAt: "2026-10-01T00:00:00Z" },
      { productId: "retry", updatedAt: "2026-10-01T00:00:00Z" },
      { productId: "changed", updatedAt: "2026-10-01T00:00:00Z" },
      { productId: "current", updatedAt: "2026-09-30T00:00:00Z" },
      { productId: "legacy", updatedAt: "2026-09-30T00:00:00Z" },
    ],
  }, queue);

  assert.deepEqual(
    response.items.map((item) => [item.productId, item.state, item.reason]),
    [
      ["new", "never_processed", "NO_HISTORY"],
      ["retry", "retry", "LAST_DISPATCH_FAILED"],
      ["changed", "changed", "SHOPIFY_UPDATED"],
      ["current", "current", "UP_TO_DATE"],
      ["legacy", "changed", "HASH_VERIFICATION_REQUIRED"],
    ],
  );
  assert.deepEqual(response.counts, {
    never_processed: 1,
    changed: 2,
    current: 1,
    active: 0,
    retry: 1,
  });
  db.close();
});

test("eligibility treats unknown timestamps conservatively and isolates stores", () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const queue = new CustomGptQueue(db);
  insertBackup(db, {
    backupId: "other-store",
    storeId: "other",
    productId: "same-product",
    status: "SENT",
    updatedAt: "2026-09-30T00:00:00Z",
    inputHash: "other-hash",
  });
  insertBackup(db, {
    backupId: "known",
    productId: "known",
    status: "SENT",
    updatedAt: "2026-09-30T00:00:00Z",
    inputHash: "known-hash",
  });

  const response = getAutoSeoEligibility(db, {
    storeId: "capozen",
    products: [
      { productId: "same-product", updatedAt: "2026-10-01T00:00:00Z" },
      { productId: "known" },
      { productId: "known-invalid", updatedAt: "not-a-date" },
    ],
  }, queue);

  assert.equal(response.items[0]?.state, "never_processed");
  assert.equal(response.items[1]?.reason, "SOURCE_TIMESTAMP_UNKNOWN");
  assert.equal(response.items[2]?.state, "never_processed");
  db.close();
});

test("eligibility marks matching queue and pending review revisions active", () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const queue = new CustomGptQueue(db);
  insertBackup(db, {
    backupId: "queue-base",
    productId: "queue-product",
    status: "SENT",
    updatedAt: "2026-10-01T00:00:00Z",
    inputHash: "queue-hash",
  });
  queue.enqueue(createTestEnqueue({ storeId: "capozen", sourceIdentity: "queue-product",
    input: { niche: "Rug", images: [] }, original: { updatedAt: "2026-10-01T00:00:00Z" } }));
  insertBackup(db, {
    backupId: "review-base",
    productId: "review-product",
    status: "SENT",
    updatedAt: "2026-10-01T00:00:00Z",
    inputHash: "review-hash",
  });
  db.prepare(`
    INSERT INTO seo_review_items (
      item_id, store_id, product_id, handle, title, review_status,
      generated_payload, shopify_updated_at
    ) VALUES ('review-item', 'capozen', 'review-product', 'review-product',
      'Review product', 'pending', '{}', '2026-10-01T00:00:00Z')
  `).run();

  const response = getAutoSeoEligibility(db, {
    storeId: "capozen",
    products: [
      { productId: "queue-product", updatedAt: "2026-10-01T00:00:00Z" },
      { productId: "review-product", updatedAt: "2026-10-01T00:00:00Z" },
    ],
  }, queue);

  assert.deepEqual(response.items.map((item) => item.state), ["active", "active"]);

  queue.clearQueue("capozen");
  const afterClear = getAutoSeoEligibility(db, {
    storeId: "capozen",
    products: [{ productId: "queue-product", updatedAt: "2026-10-01T00:00:00Z" }],
  }, queue);
  assert.deepEqual(afterClear.items[0], {
    productId: "queue-product",
    state: "retry",
    reason: "QUEUE_CLEARED",
  });
  db.close();
});

test("eligibility marks a confirmed Shopify sync as current SEO", () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const queue = new CustomGptQueue(db);
  insertBackup(db, {
    backupId: "synced-base",
    productId: "synced-product",
    status: "SENT",
    updatedAt: "2026-10-01T00:00:00Z",
    inputHash: "synced-hash",
  });
  const job = queue.enqueue(createTestEnqueue({
    storeId: "capozen",
    sourceIdentity: "synced-product",
    productId: "synced-product",
    input: { images: [], niche: "Rug" },
    original: { updatedAt: "2026-10-01T00:00:00Z" },
  }));
  db.prepare("INSERT INTO gpt_sync(job_id,token,status) VALUES (?,?,?)").run(job.id, "sync-token", "SYNCED");

  const response = getAutoSeoEligibility(db, {
    storeId: "capozen",
    products: [{ productId: "synced-product", updatedAt: "2026-10-01T00:00:00Z" }],
  }, queue);

  assert.deepEqual(response.items[0], {
    productId: "synced-product",
    jobId: job.id,
    state: "current",
    reason: "SHOPIFY_SYNCED",
  });
  assert.deepEqual(queue.clearQueue("capozen"), {
    cleared: 0,
    archived: 1,
    preservedActive: 0,
    preservedFailed: 0,
  });
  assert.equal(queue.listFiltered("capozen", {}).length, 0);
  assert.equal(queue.findLatestSourceJob("capozen", "auto_seo", "synced-product")?.shopifySyncStatus, "SYNCED");
  db.close();
});

interface HttpTestResponse {
  statusCode: number;
  readonly headers: Record<string, string>;
  body: string;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
}

function createHttpResponse(): HttpTestResponse {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body = "") {
      this.body = body;
    },
  };
}

test("eligibility HTTP handler returns success and safe validation, auth, and method errors", async () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const queue = new CustomGptQueue(db);

  const successRequest = Readable.from([
    JSON.stringify({
      storeId: "capozen",
      products: [{ productId: "new", updatedAt: "2026-10-01T00:00:00Z" }],
    }),
  ]);
  Object.assign(successRequest, {
    method: "POST",
    headers: { authorization: "Bearer secret" },
  });
  const successResponse = createHttpResponse();
  await handleAutoSeoEligibilityHttpRequest(
    successRequest as never,
    successResponse as never,
    { db, queue, authToken: "secret" },
  );
  assert.equal(successResponse.statusCode, 200);
  assert.equal(JSON.parse(successResponse.body).data.items[0].state, "never_processed");

  for (const scenario of [
    { method: "GET", headers: {}, body: "", expectedStatus: 405 },
    { method: "POST", headers: {}, body: "{}", expectedStatus: 401 },
    {
      method: "POST",
      headers: { authorization: "Bearer secret" },
      body: "{}",
      expectedStatus: 400,
    },
  ]) {
    const request = Readable.from([scenario.body]);
    Object.assign(request, { method: scenario.method, headers: scenario.headers });
    const response = createHttpResponse();
    await handleAutoSeoEligibilityHttpRequest(
      request as never,
      response as never,
      { db, queue, authToken: "secret" },
    );
    assert.equal(response.statusCode, scenario.expectedStatus);
    assert.equal(JSON.parse(response.body).success, false);
  }
  db.close();
});

test("PostgreSQL eligibility repositories preserve active-review and successful revision states", async () => {
  const db = new DatabaseSync(":memory:");
  const queue = new CustomGptQueue(db);
  const request = {
    storeId: "capozen",
    products: [
      { productId: "current", updatedAt: "2026-10-01T00:00:00.000Z" },
      { productId: "review", updatedAt: "2026-10-01T00:00:00.000Z" },
    ],
  };
  const result = await getAutoSeoEligibilityFromRepositories(
    {
      findByStoreAndProductIds: async () => [{
        id: "1",
        backupId: "backup-current",
        workflowId: "workflow-current",
        storeId: "capozen",
        shopDomain: "capozen.myshopify.com",
        productId: "current",
        productHandle: "current",
        productTitle: "Current",
        shopifyUpdatedAt: "2026-10-01T00:00:00.000Z",
        snapshotJson: "{}",
        snapshotSha256: "snapshot",
        seoInputSha256: "input",
        gptSettingsJson: null,
        downstreamStatus: "SENT",
        downstreamHttpStatus: null,
        downstreamError: null,
        downstreamSentAt: "2026-10-01T00:00:01.000Z",
        createdAt: "2026-10-01T00:00:00.000Z",
      }],
    },
    {
      findPendingByStoreAndProductIds: async () => [{
        productId: "review",
        shopifyUpdatedAt: "2026-10-01T00:00:00.000Z",
      }],
    },
    request,
    queue,
  );

  assert.deepEqual(result.items.map(item => [item.productId, item.state, item.reason]), [
    ["current", "current", "UP_TO_DATE"],
    ["review", "active", "ACTIVE_REVIEW"],
  ]);
  db.close();
});

test("authoritative run accepts new and changed products and skips unchanged products", async () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const runnerCalls: readonly AutoSeoProductPayload[][] = [];
  const mutableRunnerCalls = runnerCalls as AutoSeoProductPayload[][];
  const runner = async (input: { readonly products: readonly AutoSeoProductPayload[] }) => {
    mutableRunnerCalls.push([...input.products]);
    return { success: true, processedCount: input.products.length };
  };
  const original = createProduct({ id: "same", updatedAt: "2026-09-30T00:00:00Z" });
  const first = await handleAutoSeoRun({
    workflowId: "first",
    storeId: "capozen",
    shopDomain: "capozen.myshopify.com",
    products: [original],
  }, { db, seoContentRunner: runner });
  assert.deepEqual(first.acceptedProductIds, ["same"]);
  assert.equal(first.acceptedCount, 1);
  assert.equal(first.skippedCount, 0);

  const unchanged = await handleAutoSeoRun({
    workflowId: "unchanged",
    storeId: "capozen",
    shopDomain: "capozen.myshopify.com",
    products: [createProduct({ id: "same", updatedAt: "2026-10-01T00:00:00Z" })],
  }, { db, seoContentRunner: runner });
  assert.equal(unchanged.acceptedCount, 0);
  assert.deepEqual(unchanged.skippedProducts, [{ productId: "same", reason: "UNCHANGED" }]);

  const changed = await handleAutoSeoRun({
    workflowId: "changed",
    storeId: "capozen",
    shopDomain: "capozen.myshopify.com",
    products: [createProduct({ id: "same", title: "Changed title" })],
  }, { db, seoContentRunner: runner });
  assert.deepEqual(changed.acceptedProductIds, ["same"]);
  assert.equal(mutableRunnerCalls.length, 2, "all-skipped run must not call the runner");
  db.close();
});

test("authoritative run retries failed hashes and reports mixed accepted and skipped products", async () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const unchanged = createProduct({ id: "unchanged" });
  insertBackup(db, {
    backupId: "sent",
    productId: "unchanged",
    status: "SENT",
    updatedAt: unchanged.updatedAt,
    inputHash: calculateAutoSeoInputHash(unchanged),
  });
  const retry = createProduct({ id: "retry-product" });
  insertBackup(db, {
    backupId: "failed-retry",
    productId: "retry-product",
    status: "FAILED",
    updatedAt: retry.updatedAt,
    inputHash: calculateAutoSeoInputHash(retry),
  });
  const received: AutoSeoProductPayload[] = [];

  const result = await handleAutoSeoRun({
    workflowId: "mixed",
    storeId: "capozen",
    shopDomain: "capozen.myshopify.com",
    products: [unchanged, retry],
  }, {
    db,
    seoContentRunner: async (input) => {
      received.push(...input.products);
      return { success: true, processedCount: input.products.length };
    },
  });

  assert.deepEqual(result.acceptedProductIds, ["retry-product"]);
  assert.deepEqual(result.skippedProducts, [{ productId: "unchanged", reason: "UNCHANGED" }]);
  assert.deepEqual(received.map((product) => product.id), ["retry-product"]);
  db.close();
});

test("concurrent identical submissions dispatch once and report an active duplicate", async () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  let releaseFirstRun: (() => void) | undefined;
  const firstRunBlocked = new Promise<void>((resolve) => { releaseFirstRun = resolve; });
  let runnerCalls = 0;
  const runner = async (input: { readonly products: readonly AutoSeoProductPayload[] }) => {
    runnerCalls++;
    await firstRunBlocked;
    return { success: true, processedCount: input.products.length };
  };
  const product = createProduct({ id: "concurrent" });
  const firstPromise = handleAutoSeoRun({
    workflowId: "concurrent-one",
    storeId: "capozen",
    shopDomain: "capozen.myshopify.com",
    products: [product],
  }, { db, seoContentRunner: runner });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const second = await handleAutoSeoRun({
    workflowId: "concurrent-two",
    storeId: "capozen",
    shopDomain: "capozen.myshopify.com",
    products: [product],
  }, { db, seoContentRunner: runner });
  releaseFirstRun?.();
  const first = await firstPromise;

  assert.equal(first.acceptedCount, 1);
  assert.deepEqual(second.skippedProducts, [{ productId: "concurrent", reason: "ACTIVE_DUPLICATE" }]);
  assert.equal(runnerCalls, 1);
  db.close();
});

test("clearing Auto SEO Queue allows the unchanged product to be dispatched again without losing backups", async () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const queue = new CustomGptQueue(db);
  const product = createProduct();
  const options = { db, queue, seoContentRunner: async () => {
    queue.enqueue(createTestEnqueue({ storeId: "capozen", productId: "100", original: product }));
    return { success: true, provider: "codex_mcp" as const, processedCount: 0 };
  } };
  const request = { workflowId: "before-clear", storeId: "capozen", shopDomain: "capozen.myshopify.com", products: [product] };
  try {
    assert.equal((await handleAutoSeoRun(request, options)).acceptedCount, 1);
    assert.equal(queue.clearQueue("capozen").cleared, 1);
    const retry = await handleAutoSeoRun({ ...request, workflowId: "after-clear" }, options);
    assert.equal(retry.acceptedCount, 1);
    assert.equal(queue.list("capozen").length, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM auto_seo_product_backups").get()?.total, 2);
    const duplicate = await handleAutoSeoRun({ ...request, workflowId: "already-queued" }, options);
    assert.deepEqual(duplicate.skippedProducts, [{ productId: product.id, reason: "ACTIVE_DUPLICATE" }]);
  } finally { db.close(); }
});

test("authoritative retry checks preload queue jobs once for the complete batch", async context => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const products = ["100", "101", "102"].map(productId => createProduct({ id: `gid://shopify/Product/${productId}` }));
  const request = { workflowId: "initial", storeId: "capozen", shopDomain: "capozen.myshopify.com", products };
  const runner = async () => ({ success: true, provider: "codex_mcp" as const, processedCount: products.length });
  await handleAutoSeoRun(request, { db, seoContentRunner: runner });

  const queue = new CustomGptQueue(db);
  let bulkCalls = 0;
  let singleCalls = 0;
  const queueWithBulk = Object.assign(queue, {
    async findLatestSourceJobs(storeId: string, source: string, productIds: readonly string[]) {
      bulkCalls++;
      assert.equal(storeId, "capozen");
      assert.equal(source, "auto_seo");
      assert.deepEqual(productIds, ["100", "101", "102"]);
      return new Map();
    },
  });
  context.mock.method(queue, "findLatestSourceJob", () => {
    singleCalls++;
    return null;
  });

  try {
    const retry = await handleAutoSeoRun({ ...request, workflowId: "retry" }, {
      db,
      queue: queueWithBulk,
      seoContentRunner: runner,
    });
    assert.equal(retry.acceptedCount, 0);
    assert.equal(bulkCalls, 1);
    assert.equal(singleCalls, 0);
  } finally { db.close(); }
});

test("authoritative retry excludes active worker products even when their backup previously failed", async () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const product = createProduct();
  const request = { workflowId: "failed", storeId: "capozen", shopDomain: "capozen.myshopify.com", products: [product] };
  await handleAutoSeoRun(request, { db, seoContentRunner: async () => ({ success: false, processedCount: 0, message: "temporary" }) });
  let runnerCalls = 0;
  const queue = Object.assign(new CustomGptQueue(db), {
    async findActiveProductIds() { return new Set(["100"]); },
    async findLatestSourceJobs() { return new Map(); },
  });
  try {
    const retry = await handleAutoSeoRun({ ...request, workflowId: "retry-active" }, {
      db,
      queue,
      seoContentRunner: async () => { runnerCalls++; return { success: true, processedCount: 1 }; },
    });
    assert.equal(runnerCalls, 0);
    assert.equal(retry.acceptedCount, 0);
    assert.deepEqual(retry.skippedProducts, [{ productId: product.id, reason: "ACTIVE_DUPLICATE" }]);
  } finally { db.close(); }
});

test("dispatch-time worker collision skips only the conflicting product and preserves the rest of the batch", async () => {
  const db = new DatabaseSync(":memory:");
  initAutoSeoDbSchema(db);
  const first = createProduct({ id: "gid://shopify/Product/200", handle: "first-product" });
  const second = createProduct({ id: "gid://shopify/Product/100", handle: "second-product" });
  try {
    const result = await handleAutoSeoRun({
      workflowId: "dispatch-collision",
      storeId: "capozen",
      shopDomain: "capozen.myshopify.com",
      products: [first, second],
    }, {
      db,
      seoContentRunner: async () => ({
        success: true,
        provider: "codex_mcp",
        processedCount: 1,
        dispatchStatus: "queued",
        jobIds: ["new-job"],
        skippedProductIds: [second.id],
      }),
    });

    assert.deepEqual(result.acceptedProductIds, [first.id]);
    assert.equal(result.acceptedCount, 1);
    assert.deepEqual(result.skippedProducts, [{ productId: second.id, reason: "ACTIVE_DUPLICATE" }]);
    const backups = (db.prepare(`SELECT product_id,downstream_status,downstream_error
      FROM auto_seo_product_backups ORDER BY product_id`).all() as Array<Record<string, unknown>>)
      .map(row => ({ ...row }));
    assert.deepEqual(backups, [
      { product_id: second.id, downstream_status: "FAILED", downstream_error: "ALREADY_IN_SEO_PIPELINE" },
      { product_id: first.id, downstream_status: "SENT", downstream_error: null },
    ]);
  } finally { db.close(); }
});
