import crypto from "node:crypto";
import { getCustomGptRuntime } from "./custom-gpt-seo/runtime";
import type { SeoQueue } from "./custom-gpt-seo/queue-contract";
import type http from "node:http";
import type { DatabaseSync } from "node:sqlite";

import {
  INSERT_AUTO_SEO_BACKUP_SQL,
  INSERT_AUTO_SEO_BACKUP_UPSERT_SQL,
} from "./auto-seo-db";
import { getAutoSeoBackupRepository } from "./auto-seo-postgres-repository";
import { getAutoSeoReviewRepository } from "./auto-seo-review-postgres";
import type { AutoSeoPostgresReviewRepository } from "./auto-seo-review-postgres";
import type { AutoSeoBackupRepository } from "./auto-seo-backup-repository";
import type { AutoSeoPostgresBackupInput } from "./auto-seo-postgres-repository";
import { calculateSha256, canonicalizeJson } from "./canonical-json";
import {
  AutoSeoEligibilityValidationError,
  getAutoSeoEligibilityFromLegacyDatabase,
  getAutoSeoEligibilityFromRepositories,
  validateAutoSeoEligibilityRequest,
} from "./auto-seo-eligibility";
import { calculateAutoSeoInputHash } from "./auto-seo-input-hash";
import { getAutoSeoSentBackupDisposition } from "./auto-seo-retry";
import type { AutoSeoPostgresInsertOptions } from "./auto-seo-postgres-repository";
import { isGatewayAuthorized, MAX_BODY_BYTES } from "./http-server";
import { runSeoContent } from "./seo-content";
import { AutoSeoStoreProfileError, requireAutoSeoStoreProfile } from "./seo-content/store-profile";
import { executeSeoReviewSaveLifecycle, validateGeneratedSeoFields } from "./seo-review-lifecycle";
import type {
  AutoSeoProductPayload,
  GatewaySeoContentRequest,
  SeoContentResult,
  SeoContentRunner,
} from "./seo-content";

export type {
  AutoSeoProductPayload,
  GatewaySeoContentRequest,
  SeoContentResult,
  SeoContentRunner,
} from "./seo-content";

export interface AutoSeoRunRequest {
  readonly workflowId: string;
  readonly storeId: string;
  readonly shopDomain: string;
  readonly products: readonly AutoSeoProductPayload[];
  readonly onConflict?: "error" | "update";
}

export interface AutoSeoRunResult {
  readonly seoProvider?: "gemini" | "custom_gpt" | "codex_mcp";
  readonly workflowId: string;
  readonly backedUpCount: number;
  readonly backupIds: readonly string[];
  readonly downstreamStatus: "SENT" | "FAILED";
  readonly downstreamHttpStatus?: number | null;
  readonly downstreamError?: string | null;
  readonly reviewPersistedCount: number;
  readonly acceptedProductIds: readonly string[];
  readonly failedProductIds?: readonly string[];
  readonly acceptedCount: number;
  readonly skippedProducts: readonly AutoSeoSkippedProduct[];
  readonly skippedCount: number;
  readonly seoDispatch?:
    | {
        readonly provider: "gemini";
        readonly status: "review_ready";
        readonly reviewPersistedCount: number;
      }
    | {
        readonly provider: "custom_gpt" | "codex_mcp";
        readonly status: "queued";
        readonly jobIds: readonly string[];
      };
}

export interface AutoSeoSkippedProduct {
  readonly productId: string;
  readonly reason: "UNCHANGED" | "ACTIVE_DUPLICATE";
}

export interface AutoSeoHandlerOptions {
  readonly backupRepository?: Pick<AutoSeoBackupRepository, "claimEligibleBatch" | "updateDownstreamStatus">;
  readonly reviewRepository?: Pick<AutoSeoPostgresReviewRepository, "saveReview">;
  readonly eligibilityBackupRepository?: Pick<AutoSeoBackupRepository, "findByStoreAndProductIds">;
  readonly eligibilityReviewRepository?: Pick<AutoSeoPostgresReviewRepository, "findPendingByStoreAndProductIds">;
  /** Legacy SQLite test adapter; production never supplies this option. */
  readonly db?: DatabaseSync;
  readonly queue?: SeoQueue;
  readonly seoContentRunner?: SeoContentRunner;
  readonly storeProfileResolver?: typeof requireAutoSeoStoreProfile;
  readonly onConflict?: "error" | "update";
}

type GeminiReviewOutcome = { readonly output: unknown } | { readonly error: string };

function resolveGeminiResults(
  result: SeoContentResult, products: readonly AutoSeoProductPayload[],
): Map<string, GeminiReviewOutcome> {
  const outcomes = new Map<string, GeminiReviewOutcome>();
  const productIds = new Set(products.map(product => product.id));
  const assign = (productId: string, outcome: GeminiReviewOutcome): void => {
    if (!productIds.has(productId)) throw new Error("AUTO_SEO_REVIEW_INTEGRITY: unknown product ID");
    outcomes.set(productId, outcomes.has(productId) ? { error: "Duplicate product result" } : outcome);
  };
  if (result.productResults) {
    for (const outcome of result.productResults) assign(outcome.productId, outcome);
  } else {
    // Older single-product adapters returned only the draft. Batches require explicit Shopify IDs.
    for (const output of result.seoOutputs ?? []) {
      const fields = typeof output === "object" && output !== null ? output as Record<string, unknown> : {};
      const id = fields.productId ?? fields.id ?? (products.length === 1 ? products[0]?.id : undefined);
      if (typeof id !== "string") throw new Error("AUTO_SEO_REVIEW_INTEGRITY: missing product ID");
      assign(id, { output });
    }
  }
  return outcomes;
}

function formatIsoDateTime(dateStr?: string): string | null {
  if (!dateStr) {
    return null;
  }
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) {
    return null;
  }
  return d.toISOString();
}

export class AutoSeoValidationError extends Error {
  public constructor(
    message: string,
    public readonly code: "AUTO_SEO_INVALID_INPUT" | "AUTO_SEO_INCOMPLETE_SNAPSHOT",
  ) {
    super(message);
    this.name = "AutoSeoValidationError";
  }
}

export class AutoSeoStatusUpdateError extends Error {
  public constructor(
    message: string,
    public readonly code: "AUTO_SEO_STATUS_UPDATE_FAILED" = "AUTO_SEO_STATUS_UPDATE_FAILED",
  ) {
    super(message);
    this.name = "AutoSeoStatusUpdateError";
  }
}

export function validateAutoSeoRunInput(body: unknown): AutoSeoRunRequest {
  if (!body || typeof body !== "object") {
    throw new AutoSeoValidationError("Request body must be a JSON object", "AUTO_SEO_INVALID_INPUT");
  }

  const req = body as Partial<AutoSeoRunRequest>;

  if (typeof req.workflowId !== "string" || req.workflowId.trim() === "") {
    throw new AutoSeoValidationError("workflowId is required", "AUTO_SEO_INVALID_INPUT");
  }
  if (typeof req.storeId !== "string" || req.storeId.trim() === "") {
    throw new AutoSeoValidationError("storeId is required", "AUTO_SEO_INVALID_INPUT");
  }
  if (typeof req.shopDomain !== "string" || req.shopDomain.trim() === "") {
    throw new AutoSeoValidationError("shopDomain is required", "AUTO_SEO_INVALID_INPUT");
  }
  if (!Array.isArray(req.products) || req.products.length === 0) {
    throw new AutoSeoValidationError("products must be a non-empty array", "AUTO_SEO_INVALID_INPUT");
  }

  const seenIds = new Set<string>();
  for (const product of req.products) {
    if (!product || typeof product !== "object") {
      throw new AutoSeoValidationError("Each product must be an object", "AUTO_SEO_INVALID_INPUT");
    }
    if (typeof product.id !== "string" || product.id.trim() === "") {
      throw new AutoSeoValidationError("Each product must have a non-empty id", "AUTO_SEO_INVALID_INPUT");
    }

    const trimmedId = product.id.trim();
    if (seenIds.has(trimmedId)) {
      throw new AutoSeoValidationError(
        `Duplicate product id found in request: ${trimmedId}`,
        "AUTO_SEO_INVALID_INPUT",
      );
    }
    seenIds.add(trimmedId);

    if (product.hasMoreImages === true) {
      throw new AutoSeoValidationError(
        `Product ${trimmedId} has incomplete images (hasMoreImages=true)`,
        "AUTO_SEO_INCOMPLETE_SNAPSHOT",
      );
    }
    if (product.hasMoreVariants === true) {
      throw new AutoSeoValidationError(
        `Product ${trimmedId} has incomplete variants (hasMoreVariants=true)`,
        "AUTO_SEO_INCOMPLETE_SNAPSHOT",
      );
    }
  }

  return {
    workflowId: req.workflowId.trim(),
    storeId: req.storeId.trim(),
    shopDomain: req.shopDomain.trim(),
    products: req.products,
    onConflict:
      req.onConflict === "update" || req.onConflict === "error"
        ? req.onConflict
        : undefined,
  };
}

export function executeAutoSeoBackup(
  db: DatabaseSync,
  request: AutoSeoRunRequest,
  options?: {
    readonly onConflict?: "error" | "update";
    readonly inputHashes?: ReadonlyMap<string, string>;
  },
): { readonly backupIds: string[]; readonly productIds: string[] } {
  const backupIds: string[] = [];
  const productIds: string[] = [];

  const shouldUpsert = request.onConflict === "update" || options?.onConflict === "update";
  const insertStmt = db.prepare(
    shouldUpsert ? INSERT_AUTO_SEO_BACKUP_UPSERT_SQL : INSERT_AUTO_SEO_BACKUP_SQL,
  );

  for (const product of request.products) {
    const canonicalJson = canonicalizeJson(product);
    const sha256 = calculateSha256(canonicalJson);
    const backupId = crypto.randomUUID();
    const formattedUpdatedAt = formatIsoDateTime(product.updatedAt);

    insertStmt.run(
      backupId,
      request.workflowId,
      request.storeId,
      request.shopDomain,
      product.id,
      product.handle ?? "",
      product.title ?? "",
      formattedUpdatedAt,
      canonicalJson,
      sha256,
      options?.inputHashes?.get(product.id) ?? calculateAutoSeoInputHash(product),
    );

    backupIds.push(backupId);
    productIds.push(product.id);
  }

  return { backupIds, productIds };
}

export function updateDownstreamStatus(
  db: DatabaseSync,
  workflowId: string,
  backupIds: readonly string[],
  status: "SENT" | "FAILED",
  httpStatus?: number | null,
  error?: string | null,
): void {
  if (backupIds.length === 0) {
    return;
  }

  const placeholders = backupIds.map(() => "?").join(",");
  const updateSql = `
    UPDATE auto_seo_product_backups
    SET downstream_status = ?,
        downstream_http_status = ?,
        downstream_error = ?,
        downstream_sent_at = ?
    WHERE workflow_id = ? AND backup_id IN (${placeholders})
  `;

  const truncatedError = error ? error.slice(0, 1000) : null;
  const sentAt = new Date().toISOString();
  const stmt = db.prepare(updateSql);
  stmt.run(
    status,
    httpStatus ?? null,
    truncatedError,
    sentAt,
    workflowId,
    ...backupIds,
  );
}

export async function handleAutoSeoRun(
  body: unknown,
  options?: AutoSeoHandlerOptions,
): Promise<AutoSeoRunResult> {
  const request = validateAutoSeoRunInput(body);
  // Fail before creating a durable backup/outbox entry. Custom test adapters
  // can supply their own resolver or generation runner explicitly.
  const storeProfile = !options?.seoContentRunner || options.storeProfileResolver
    ? (options?.storeProfileResolver ?? requireAutoSeoStoreProfile)(request)
    : undefined;
  const db = options?.db;
  const repository = options?.backupRepository ?? (db ? undefined : getAutoSeoBackupRepository());
  const runner = options?.seoContentRunner ?? runSeoContent;
  const selectedSettings = options?.seoContentRunner ? undefined : (await getCustomGptRuntime().queue.settings(request.storeId));
  const queue = options?.queue ?? (!options?.seoContentRunner ? getCustomGptRuntime().queue : undefined);

  let backupIds: string[] = [];
  const acceptedProducts: AutoSeoProductPayload[] = [];
  const skippedProducts: AutoSeoSkippedProduct[] = [];
  const records: AutoSeoPostgresBackupInput[] = request.products.map(product => {
    const snapshotJson = canonicalizeJson(product);
    return {
      backupId: crypto.randomUUID(), workflowId: request.workflowId, storeId: request.storeId,
      shopDomain: request.shopDomain, productId: product.id, productHandle: product.handle ?? "",
      productTitle: product.title ?? "", shopifyUpdatedAt: formatIsoDateTime(product.updatedAt),
      snapshotJson, snapshotSha256: calculateSha256(snapshotJson),
      seoInputSha256: calculateAutoSeoInputHash(product),
    };
  });
  const resolveSentBackup: AutoSeoPostgresInsertOptions["resolveSentBackup"] = queue
    ? await (async () => {
      const sourceIdentities = records.map(record => record.productId.replace(/^gid:\/\/shopify\/Product\//, ""));
      const jobs = queue.findLatestSourceJobs
        ? await queue.findLatestSourceJobs(request.storeId, "auto_seo", sourceIdentities)
        : new Map(await Promise.all(sourceIdentities.map(async sourceIdentity => [
          sourceIdentity,
          await queue.findLatestSourceJob(request.storeId, "auto_seo", sourceIdentity),
        ] as const)));
      const activeProductIds = queue.findActiveProductIds
        ? await queue.findActiveProductIds(request.storeId, sourceIdentities)
        : new Set<string>();
      const pendingReviewProductIds = db
        ? new Set(records.filter(record => Boolean(db.prepare("SELECT 1 FROM seo_review_items WHERE store_id=? AND product_id=? AND deleted_at IS NULL AND review_status='pending' LIMIT 1").get(record.storeId, record.productId))).map(record => record.productId))
        : new Set((await (options?.eligibilityReviewRepository ?? getAutoSeoReviewRepository()).findPendingByStoreAndProductIds(
          request.storeId,
          records.map(record => record.productId),
        )).map(review => review.productId));
      return async (
        record: AutoSeoPostgresBackupInput,
        status: "SENT" | "FAILED" | undefined,
      ) => {
        const sourceIdentity = record.productId.replace(/^gid:\/\/shopify\/Product\//, "");
        if (activeProductIds.has(sourceIdentity) || pendingReviewProductIds.has(record.productId)) {
          return "ACTIVE_DUPLICATE";
        }
        const job = jobs.get(sourceIdentity) ?? null;
        if (status === "SENT") return getAutoSeoSentBackupDisposition(job, false);
        if (job?.shopifySyncStatus === "SYNCED") return "UNCHANGED";
        if (job && job.status !== "CANCELLED") return "ACTIVE_DUPLICATE";
        return "RETRY";
      };
    })()
    : undefined;
  let acceptedRecords: readonly AutoSeoPostgresBackupInput[] = [];

  if (db) {
    const inputHashes = new Map(request.products.map(product => [product.id, calculateAutoSeoInputHash(product)] as const));
    db.exec("BEGIN IMMEDIATE");
    try {
      const matchingRevisionStatement = db.prepare(`
        SELECT downstream_status
        FROM auto_seo_product_backups
        WHERE store_id = ? AND product_id = ? AND seo_input_sha256 = ?
        ORDER BY CASE downstream_status WHEN 'NOT_SENT' THEN 0 WHEN 'SENT' THEN 1 ELSE 2 END, id DESC
        LIMIT 1
      `);
      for (const product of request.products) {
        const inputHash = inputHashes.get(product.id);
        if (!inputHash) throw new Error(`AUTO_SEO_INPUT_HASH_REQUIRED: ${product.id}`);
        const matchingRevision = matchingRevisionStatement.get(
          request.storeId,
          product.id,
          inputHash,
        ) as { downstream_status: "NOT_SENT" | "SENT" | "FAILED" } | undefined;
        if (matchingRevision?.downstream_status === "NOT_SENT") {
          skippedProducts.push({ productId: product.id, reason: "ACTIVE_DUPLICATE" });
        } else if (resolveSentBackup) {
          const record = records.find(record => record.productId === product.id);
          const status = matchingRevision?.downstream_status === "SENT" || matchingRevision?.downstream_status === "FAILED"
            ? matchingRevision.downstream_status
            : undefined;
          const disposition = record ? await resolveSentBackup(record, status) : "UNCHANGED";
          if (disposition === "RETRY") acceptedProducts.push(product);
          else skippedProducts.push({ productId: product.id, reason: disposition });
        } else if (matchingRevision?.downstream_status === "SENT") {
          skippedProducts.push({ productId: product.id, reason: "UNCHANGED" });
        } else {
          acceptedProducts.push(product);
        }
      }
      if (acceptedProducts.length > 0) {
        const backupResult = executeAutoSeoBackup(db, { ...request, products: acceptedProducts }, {
          onConflict: options?.onConflict ?? request.onConflict,
          inputHashes,
        });
        backupIds = [...backupResult.backupIds];
        acceptedRecords = acceptedProducts.map((product, index) => {
          const record = records.find(candidate => candidate.productId === product.id);
          const backupId = backupIds[index];
          if (!record || !backupId) throw new Error(`AUTO_SEO_BACKUP_INTEGRITY: ${product.id}`);
          return { ...record, backupId };
        });
      }
      if (backupIds.length > 0 && selectedSettings && selectedSettings.provider !== "gemini") {
        db.prepare("UPDATE auto_seo_product_backups SET gpt_settings_json=? WHERE workflow_id=? AND store_id=?").run(JSON.stringify(selectedSettings), request.workflowId, request.storeId);
      }
      db.exec("COMMIT");
    } catch (dbError) {
      db.exec("ROLLBACK");
      throw dbError;
    }
  } else {
    if (!repository) throw new Error("Auto SEO backup repository is unavailable");
    const claim = await repository.claimEligibleBatch(records, {
      onConflict: request.onConflict === "update" || options?.onConflict === "update" ? "update" : "error",
      ...(selectedSettings && selectedSettings.provider !== "gemini" ? { gptSettingsJson: JSON.stringify(selectedSettings) } : {}),
      resolveSentBackup,
    });
    acceptedRecords = claim.acceptedRecords;
    backupIds = acceptedRecords.map(record => record.backupId);
    skippedProducts.push(...claim.skippedProducts);
    const acceptedIds = new Set(acceptedRecords.map(record => record.productId));
    acceptedProducts.push(...request.products.filter(product => acceptedIds.has(product.id)));
  }

  // Only after successful COMMIT may the system hand off the same products to SEO content runner
  let downstreamStatus: "SENT" | "FAILED" = "FAILED";
  let downstreamError: string | null = null;
  let seoProvider: "gemini" | "custom_gpt" | "codex_mcp" | undefined;
  let reviewPersistedCount = 0;
  let seoDispatch: AutoSeoRunResult["seoDispatch"];
  let confirmedProducts = acceptedProducts;
  const failedReviews = new Map<string, string>();
  let activeDuplicateBackupIds: readonly string[] = [];

  if (acceptedProducts.length === 0) {
    return {
      workflowId: request.workflowId,
      backedUpCount: 0,
      backupIds: [],
      downstreamStatus: "SENT",
      downstreamHttpStatus: null,
      downstreamError: null,
      reviewPersistedCount: 0,
      acceptedProductIds: [],
      acceptedCount: 0,
      skippedProducts,
      skippedCount: skippedProducts.length,
    };
  }

  const dispatchedProducts = acceptedProducts.length === request.products.length
    ? request.products
    : acceptedProducts;

  try {
    const seoResult = await runner({
      workflowId: request.workflowId,
      storeId: request.storeId,
      shopDomain: request.shopDomain,
      products: dispatchedProducts,
    }, { providerSettings: selectedSettings, storeProfile });

    seoProvider = seoResult.provider;
    if (seoResult && (seoResult.success === true || seoResult.productResults)) {
      const dispatchedProductIds = new Set(dispatchedProducts.map(product => product.id));
      const activeDuplicateProductIds = new Set(
        (seoResult.skippedProductIds ?? []).filter(productId => dispatchedProductIds.has(productId)),
      );
      if (activeDuplicateProductIds.size > 0) {
        confirmedProducts = acceptedProducts.filter(product => !activeDuplicateProductIds.has(product.id));
        activeDuplicateBackupIds = acceptedRecords
          .filter(record => activeDuplicateProductIds.has(record.productId))
          .map(record => record.backupId);
        skippedProducts.push(...[...activeDuplicateProductIds].map(productId => ({
          productId,
          reason: "ACTIVE_DUPLICATE" as const,
        })));
      }
      if (seoProvider === "custom_gpt" || seoProvider === "codex_mcp") {
        seoDispatch = {
          provider: seoProvider,
          status: "queued",
          jobIds: seoResult.jobIds ?? [],
        };
      }
      const isExternalQueueProvider =
        seoProvider === "custom_gpt" || seoProvider === "codex_mcp";
      if (
        !isExternalQueueProvider &&
        (seoResult.productResults || seoResult.seoOutputs?.length || seoProvider === "gemini")
      ) {
        const outcomes = resolveGeminiResults(seoResult, confirmedProducts);
        for (const matchedProduct of confirmedProducts) {
          try {
            const outcome = outcomes.get(matchedProduct.id);
            if (!outcome) throw new Error("Missing product result");
            if ("error" in outcome) throw new Error(outcome.error);
            const output = outcome.output;
            if (options?.db) {
              await executeSeoReviewSaveLifecycle(
                {
                  storeId: request.storeId,
                  productId: matchedProduct.id,
                  handle: matchedProduct.handle,
                  title: matchedProduct.title,
                  shopifyUpdatedAt: matchedProduct.updatedAt ?? null,
                  generatedOutput: output,
                },
                { db: options.db },
              );
            } else {
              const validated = validateGeneratedSeoFields(output, matchedProduct.handle);
              const backup = acceptedRecords.find(record => record.productId === matchedProduct.id);
              if (!backup) throw new Error(`AUTO_SEO_REVIEW_INTEGRITY: backup missing for ${matchedProduct.id}`);
              await (options?.reviewRepository ?? getAutoSeoReviewRepository()).saveReview({
                itemId: `${request.storeId}:${matchedProduct.id}`,
                storeId: request.storeId,
                productId: matchedProduct.id,
                handle: validated.handle,
                title: validated.title,
                reviewStatus: "pending",
                generatedPayload: JSON.stringify(output),
                shopifyUpdatedAt: matchedProduct.updatedAt ?? null,
                backupId: backup.backupId,
              });
            }
            reviewPersistedCount++;
          } catch (error: unknown) {
            failedReviews.set(matchedProduct.id, error instanceof Error ? error.message : "SEO Review persistence failed");
          }
        }
        confirmedProducts = confirmedProducts.filter(product => !failedReviews.has(product.id));
      }
      if (reviewPersistedCount > 0 && (seoProvider === "gemini" || !seoProvider)) {
        seoProvider = "gemini";
        seoDispatch = {
          provider: "gemini",
          status: "review_ready",
          reviewPersistedCount,
        };
      }
      downstreamStatus = failedReviews.size ? "FAILED" : "SENT";
      if (failedReviews.size) {
        downstreamError = Array.from(failedReviews, ([id, error]) => `${id}: ${error}`).join("; ");
      }
    } else {
      downstreamStatus = "FAILED";
      downstreamError =
        seoResult && typeof seoResult.message === "string" && seoResult.message
          ? seoResult.message
          : "SEO content generation failed";
    }
  } catch (err: unknown) {
    downstreamStatus = "FAILED";
    if (err instanceof Error) {
      downstreamError = err.message;
    } else if (
      typeof err === "object" &&
      err !== null &&
      "message" in err &&
      typeof (err as { message: unknown }).message === "string"
    ) {
      downstreamError = (err as { message: string }).message;
    } else {
      downstreamError = String(err);
    }
  }

  // Update backup rows with downstream status (failure does not roll back committed backups)
  try {
    const writeStatus = async (ids: readonly string[], status: "SENT" | "FAILED", error: string | null): Promise<void> => {
      if (!ids.length) return;
      if (db) updateDownstreamStatus(db, request.workflowId, ids, status, null, error);
      else if (repository) await repository.updateDownstreamStatus(request.workflowId, ids, status, null, error);
      else throw new Error("Auto SEO backup repository is unavailable");
    };
    const excludedBackupIds = new Set(activeDuplicateBackupIds);
    for (const record of acceptedRecords) {
      const error = failedReviews.get(record.productId);
      if (error !== undefined) {
        excludedBackupIds.add(record.backupId);
        await writeStatus([record.backupId], "FAILED", error);
      }
    }
    await writeStatus(backupIds.filter(id => !excludedBackupIds.has(id)),
      failedReviews.size ? "SENT" : downstreamStatus, failedReviews.size ? null : downstreamError);
    await writeStatus(activeDuplicateBackupIds, "FAILED", "ALREADY_IN_SEO_PIPELINE");
  } catch (updateErr: unknown) {
    const message = updateErr instanceof Error ? updateErr.message : String(updateErr);
    throw new AutoSeoStatusUpdateError(
      `Failed to update downstream status in backups table: ${message}`,
    );
  }

  return {
    workflowId: request.workflowId,
    ...(seoProvider ? { seoProvider } : {}),
    backedUpCount: backupIds.length,
    backupIds,
    downstreamStatus,
    downstreamHttpStatus: null,
    downstreamError,
    reviewPersistedCount,
    acceptedProductIds: confirmedProducts.map(product => product.id),
    ...(failedReviews.size ? { failedProductIds: [...failedReviews.keys()] } : {}),
    acceptedCount: confirmedProducts.length,
    skippedProducts,
    skippedCount: skippedProducts.length,
    ...(seoDispatch ? { seoDispatch } : {}),
  };
}

export interface AutoSeoHttpRequestOptions extends AutoSeoHandlerOptions {
  readonly authToken?: string;
  readonly maxBodyBytes?: number;
}

function rejectOversizedAutoSeoBody(req: http.IncomingMessage, res: http.ServerResponse, limit: number): void {
  // Flush the error response before closing; destroying req first becomes a proxy 502.
  res.statusCode = 413;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Connection", "close");
  res.end(JSON.stringify({ success: false, error: {
    code: "AUTO_SEO_PAYLOAD_TOO_LARGE", message: `Auto SEO request exceeds the ${limit} byte limit. Split products into smaller batches.`,
  } }));
  req.resume();
}

export async function handleAutoSeoHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options?: AutoSeoHttpRequestOptions,
): Promise<void> {
  const maxBodyBytes =
    options?.maxBodyBytes && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : MAX_BODY_BYTES;

  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        success: false,
        error: { code: "AUTO_SEO_INVALID_INPUT", message: "Method Not Allowed" },
      }),
    );
    return;
  }

  if (options?.authToken && !isGatewayAuthorized(req.headers, options.authToken)) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        success: false,
        error: {
          code: "AUTO_SEO_AUTH_FAILED",
          message: "Unauthorized: Invalid or missing Gateway authentication token",
        },
      }),
    );
    return;
  }

  try {
    const clHeader = req.headers["content-length"];
    if (clHeader) {
      const cl = Number.parseInt(clHeader, 10);
      if (!Number.isNaN(cl) && cl > maxBodyBytes) {
        rejectOversizedAutoSeoBody(req, res, maxBodyBytes);
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        rejectOversizedAutoSeoBody(req, res, maxBodyBytes);
        return;
      }
      chunks.push(buf);
    }

    const bodyBuffer = Buffer.concat(chunks);
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          success: false,
          error: { code: "AUTO_SEO_INVALID_INPUT", message: "Invalid JSON body" },
        }),
      );
      return;
    }

    const result = await handleAutoSeoRun(parsedBody, options);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ success: true, data: result }));
  } catch (err: unknown) {
    if (err instanceof AutoSeoStoreProfileError) {
      res.statusCode = 409;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ success: false, error: { code: err.code, message: err.message } }));
      return;
    }
    if (err instanceof AutoSeoValidationError) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          success: false,
          error: { code: err.code, message: err.message },
        }),
      );
      return;
    }

    if (err instanceof AutoSeoStatusUpdateError) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          success: false,
          error: { code: err.code, message: err.message },
        }),
      );
      return;
    }

    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        success: false,
        error: {
          code: "AUTO_SEO_BACKUP_FAILED",
          message: err instanceof Error ? err.message : "Auto SEO Backup Failed",
        },
      }),
    );
  }
}

export async function handleAutoSeoEligibilityHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options?: AutoSeoHttpRequestOptions,
): Promise<void> {
  const maxBodyBytes = options?.maxBodyBytes && options.maxBodyBytes > 0
    ? options.maxBodyBytes
    : MAX_BODY_BYTES;
  if (req.method !== "POST") {
    res.statusCode = 405;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      success: false,
      error: { code: "AUTO_SEO_INVALID_INPUT", message: "Method Not Allowed" },
    }));
    return;
  }
  if (options?.authToken && !isGatewayAuthorized(req.headers, options.authToken)) {
    res.statusCode = 401;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      success: false,
      error: { code: "AUTO_SEO_AUTH_FAILED", message: "Unauthorized: Invalid or missing Gateway authentication token" },
    }));
    return;
  }

  try {
    const contentLength = req.headers["content-length"];
    if (contentLength && Number.parseInt(contentLength, 10) > maxBodyBytes) {
      req.destroy();
      res.statusCode = 413;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({
        success: false,
        error: { code: "AUTO_SEO_INVALID_INPUT", message: `Payload Too Large: request body exceeds ${maxBodyBytes} bytes limit` },
      }));
      return;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      totalBytes += buffer.length;
      if (totalBytes > maxBodyBytes) {
        req.destroy();
        res.statusCode = 413;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          success: false,
          error: { code: "AUTO_SEO_INVALID_INPUT", message: `Payload Too Large: request body exceeds ${maxBodyBytes} bytes limit` },
        }));
        return;
      }
      chunks.push(buffer);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new AutoSeoEligibilityValidationError("Invalid JSON body");
    }
    const request = validateAutoSeoEligibilityRequest(body);
    const queue = options?.queue ?? getCustomGptRuntime().queue;
    const result = options?.db
      ? await getAutoSeoEligibilityFromLegacyDatabase(options.db, request, queue)
      : await getAutoSeoEligibilityFromRepositories(
          options?.eligibilityBackupRepository ?? getAutoSeoBackupRepository(),
          options?.eligibilityReviewRepository ?? getAutoSeoReviewRepository(),
          request,
          queue,
        );
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ success: true, data: result }));
  } catch (error: unknown) {
    const isValidation = error instanceof AutoSeoEligibilityValidationError;
    res.statusCode = isValidation ? 400 : 500;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      success: false,
      error: {
        code: isValidation ? error.code : "AUTO_SEO_ELIGIBILITY_FAILED",
        message: error instanceof Error ? error.message : "Failed to load Auto SEO eligibility",
      },
    }));
  }
}
