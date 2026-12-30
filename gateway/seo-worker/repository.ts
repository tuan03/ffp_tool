import { createHash, randomBytes, randomUUID } from "node:crypto";

import { canonicalizeJson } from "../canonical-json";
import { buildQueueDisplay } from "../custom-gpt-seo/queue-display";
import type { GptSeoJob, GptStage } from "../../src/modules/custom-gpt-seo";

import type { WorkerDatabase, WorkerSql } from "./database";
import type { WorkerLease, WorkerPrincipal, WorkerRun } from "./protocol";
import {
  getRetryDelay,
  getWorkerProductKey,
  SeoWorkerError,
  validateTargetCount,
  WORKER_DEFAULTS,
  WORKER_STAGE_LEASE_MS,
} from "./protocol";
import { decodeWorkToken } from "./protocol-handshake";
import type { AgentAccessPage, AgentRunPage } from "../../src/modules/custom-gpt-seo";
import { SeoWorkerMetrics } from "./metrics";
import { migrateLegacyWorkerJob } from "./job-migration";
import { CLAIM_OUTSIDE_OTHER_BATCHES, CLI_CANDIDATES_FROM, hasCliReservations } from "./cli-reservations";

function digest(value: unknown): string { return createHash("sha256").update(canonicalizeJson(value)).digest("hex"); }
function requireLabel(value: string): void {
  if (!value.trim() || value.length > 200 || /[\x00-\x1f]/.test(value)) throw new SeoWorkerError("INVALID_IDENTIFIER");
}
function safeValidationError(value: string): string {
  return value
    .replace(/\b((?:postgres(?:ql)?|https?):\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[redacted]@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/_=.-]+/gi, "$1 [redacted]")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000);
}
function runOutput(row: Record<string, unknown>): WorkerRun {
  return { id: String(row.id), target: Number(row.target), successful: Number(row.successful),
    state: row.state as WorkerRun["state"], stopReason: row.stop_reason === null ? null : String(row.stop_reason) };
}
function leaseOutput(row: Record<string, unknown>): WorkerLease {
  return { jobId: String(row.job_id), runId: String(row.run_id), sessionId: String(row.session_id),
    leaseId: String(row.lease_id), leaseVersion: Number(row.lease_version), expiresAt: Number(row.expires_at) };
}

export class SeoWorkerRepository {
  readonly metrics: SeoWorkerMetrics;
  constructor(private readonly database: WorkerDatabase, private readonly now: () => number = Date.now,
    private readonly jitter: () => number = Math.random) { this.metrics = new SeoWorkerMetrics(database, now); }

  private read<T>(operation: (sql: WorkerSql) => Promise<T>): Promise<T> {
    return this.database.read ? this.database.read(operation) : this.database.transaction(operation);
  }

  async listAccess(storeId: string, offset: number): Promise<AgentAccessPage> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new SeoWorkerError("INVALID_OFFSET");
    return this.read(async sql => {
      const total = Number((await sql.query("SELECT count(*) AS total FROM seo_worker_tokens WHERE deleted_at IS NULL AND (all_stores OR store_id=$1 OR store_ids @> jsonb_build_array($1::text))", [storeId])).rows[0].total);
      const rows = (await sql.query(`SELECT t.id,t.store_id,t.store_ids,t.worker_id,t.created_by,t.expires_at,t.is_permanent,t.all_stores,t.revoked_at,t.last_used_at,
        (SELECT w.job_id FROM seo_worker_jobs w WHERE w.token_id=t.id AND w.lease_id IS NOT NULL LIMIT 1) AS job_id
        FROM seo_worker_tokens t WHERE t.deleted_at IS NULL AND (t.all_stores OR t.store_id=$1 OR t.store_ids @> jsonb_build_array($1::text)) ORDER BY t.created_at DESC,t.id LIMIT 50 OFFSET $2`, [storeId, offset])).rows;
      const mode = (await sql.query("SELECT enabled FROM seo_worker_stores WHERE store_id=$1", [storeId])).rows[0];
      return { total, nextOffset: offset + rows.length < total ? offset + rows.length : null, claimsEnabled: mode?.enabled === true,
        tokens: rows.map(row => ({ id: String(row.id), workerId: String(row.worker_id), createdBy: String(row.created_by),
          storeIds: row.all_stores === true ? [] : [...new Set([String(row.store_id), ...(Array.isArray(row.store_ids) ? row.store_ids.filter((value): value is string => typeof value === "string") : [])])],
          expiresAt: row.is_permanent === true ? null : Number(row.expires_at), isPermanent: row.is_permanent === true,
          allStores: row.all_stores === true, revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
          lastSeenAt: row.last_used_at === null ? null : Number(row.last_used_at), jobId: row.job_id === null ? null : String(row.job_id) })) };
    });
  }

  async listRuns(storeId: string, offset: number): Promise<AgentRunPage> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new SeoWorkerError("INVALID_OFFSET");
    return this.read(async sql => {
      const total = Number((await sql.query("SELECT count(*) AS total FROM seo_worker_runs WHERE store_id=$1", [storeId])).rows[0].total);
      const rows = (await sql.query("SELECT * FROM seo_worker_runs WHERE store_id=$1 ORDER BY created_at DESC,id LIMIT 50 OFFSET $2", [storeId, offset])).rows;
      return { total, nextOffset: offset + rows.length < total ? offset + rows.length : null,
        runs: rows.map(row => ({ ...runOutput(row), workerId: String(row.worker_id) })) };
    });
  }

  async issueToken(input: { storeId: string; workerId: string; createdBy: string }): Promise<{ token: string; tokenId: string; expiresAt: null; isPermanent: true; allStores: true }> {
    for (const value of [input.storeId, input.workerId, input.createdBy]) requireLabel(value);
    const token = `ffp_worker_${randomBytes(32).toString("base64url")}`;
    const tokenId = randomUUID();
    const compatibilityExpiry = this.now() + 24 * 60 * 60_000;
    await this.database.transaction(async sql => {
      await sql.query(`INSERT INTO seo_worker_tokens(id,store_id,worker_id,token_hash,created_by,created_at,expires_at,store_ids,is_permanent,all_stores)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'[]'::jsonb,true,true)`, [tokenId, input.storeId, input.workerId, digest(token), input.createdBy, this.now(), compatibilityExpiry]);
    });
    return { token, tokenId, expiresAt: null, isPermanent: true, allStores: true };
  }

  private async authenticate(sql: WorkerSql, token: string, options?: { readonly readOnly?: boolean }): Promise<WorkerPrincipal> {
    const lockClause = options?.readOnly ? "" : " FOR UPDATE";
    const row = (await sql.query(`SELECT * FROM seo_worker_tokens WHERE token_hash=$1${lockClause}`, [digest(token)])).rows[0];
    if (!row) throw new SeoWorkerError("INVALID_TOKEN");
    if (row.revoked_at !== null) throw new SeoWorkerError("TOKEN_REVOKED");
    const isPermanent = row.is_permanent === true;
    const currentTime = this.now();
    if (!isPermanent && Number(row.expires_at) <= currentTime) throw new SeoWorkerError("TOKEN_EXPIRED");
    if (row.last_used_at === null || currentTime - Number(row.last_used_at) >= 30_000) {
      await sql.query("UPDATE seo_worker_tokens SET last_used_at=$2 WHERE id=$1", [row.id, currentTime]);
    }
    const storeIds = [...new Set([String(row.store_id), ...(Array.isArray(row.store_ids) ? row.store_ids.filter((value): value is string => typeof value === "string") : [])])];
    const storeId = String(row.selected_store_id ?? row.store_id);
    const allStores = row.all_stores === true;
    if (!allStores && !storeIds.includes(storeId)) throw new SeoWorkerError("STORE_NOT_AUTHORIZED");
    return { tokenId: String(row.id), storeId, storeIds: allStores ? [] : storeIds, allStores,
      workerId: String(row.worker_id), expiresAt: isPermanent ? null : Number(row.expires_at) };
  }

  async identify(token: string): Promise<WorkerPrincipal> {
    return this.database.transaction(sql => this.authenticate(sql, token, { readOnly: true }));
  }

  async selectStore(token: string, storeId: string, expectedStoreId: string, requestId: string): Promise<WorkerPrincipal> {
    requireLabel(storeId);
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      if (!principal.allStores && !principal.storeIds.includes(storeId)) throw new SeoWorkerError("STORE_NOT_AUTHORIZED");
      return this.idempotent(sql, `${principal.tokenId}:select-store`, requestId, { storeId, expectedStoreId }, async () => {
        if (principal.storeId !== expectedStoreId) throw new SeoWorkerError("STORE_SELECTION_CHANGED");
        if (storeId === principal.storeId) return principal;
        // Locking the token serializes selection with claim, heartbeat and revoke.
        const busy = (await sql.query(`SELECT 1 FROM seo_worker_jobs WHERE token_id=$1 AND lease_id IS NOT NULL
          UNION ALL SELECT 1 FROM seo_worker_runs WHERE state='RUNNING'
          AND session_id IN (SELECT id FROM seo_worker_sessions WHERE token_id=$1) LIMIT 1`, [principal.tokenId])).rows;
        if (busy.length) throw new SeoWorkerError("WORKER_BUSY_FINISH_RUN_FIRST");
        await sql.query("UPDATE seo_worker_sessions SET active=false WHERE token_id=$1", [principal.tokenId]);
        await sql.query("UPDATE seo_worker_tokens SET selected_store_id=$2 WHERE id=$1", [principal.tokenId, storeId]);
        return { ...principal, storeId };
      });
    });
  }

  async queueStatus(token: string): Promise<{ counts: Readonly<Record<string, number>> }> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token, { readOnly: true });
      const rows = (await sql.query(`SELECT w.state,count(*) AS count FROM seo_worker_jobs w JOIN gpt_jobs j ON j.id=w.job_id
        WHERE w.store_id=$1 AND j.provider='codex_mcp' GROUP BY w.state`, [principal.storeId])).rows;
      return { counts: Object.fromEntries(rows.map(row => [String(row.state), Number(row.count)])) };
    });
  }

  async finishWorker(token: string, sessionId: string, requestId: string): Promise<{ finished: true }> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      return this.idempotent(sql, `${principal.tokenId}:worker-finish`, requestId, { sessionId }, async () => {
        await this.session(sql, principal, sessionId);
        for (const row of (await sql.query("SELECT * FROM seo_worker_jobs WHERE session_id=$1 AND lease_id IS NOT NULL FOR UPDATE", [sessionId])).rows) await this.endLease(sql, row, "WORKER_STOPPED", true);
        await sql.query("UPDATE seo_worker_runs SET state='PARTIAL',stop_reason='WORKER_STOPPED',updated_at=$2 WHERE session_id=$1 AND state='RUNNING'", [sessionId, this.now()]);
        await sql.query("UPDATE seo_worker_sessions SET active=false WHERE id=$1", [sessionId]);
        return { finished: true as const };
      });
    });
  }

  async readJob(token: string, lease: WorkerLease): Promise<GptSeoJob> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.assertLease(sql, principal, lease);
      const row = (await sql.query("SELECT payload FROM gpt_jobs WHERE id=$1 AND store_id=$2", [lease.jobId, principal.storeId])).rows[0];
      if (!row) throw new SeoWorkerError("JOB_NOT_FOUND");
      return JSON.parse(String(row.payload)) as GptSeoJob;
    });
  }

  async saveCheckpoint(token: string, lease: WorkerLease, input: {
    readonly requestId: string; readonly stage: GptStage | "customizerAudit"; readonly payload: unknown; readonly expectedCheckpoints: unknown; readonly requestPayload?: unknown;
  }): Promise<{ jobId: string; status: string }> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.session(sql, principal, lease.sessionId);
      const scope = `${principal.tokenId}:${lease.jobId}:${lease.leaseVersion}:checkpoint`;
      // A committed receipt survives completion, but only its original authenticated session can retrieve it.
      return this.idempotent(sql, scope, input.requestId, input.requestPayload ?? { stage: input.stage, payload: input.payload }, async () => {
        const worker = await this.assertLease(sql, principal, lease);
        const row = (await sql.query("SELECT payload FROM gpt_jobs WHERE id=$1 FOR UPDATE", [lease.jobId])).rows[0];
        const job = JSON.parse(String(row.payload)) as GptSeoJob;
        if (input.stage === "analysis" || input.stage === "customizerAudit") {
          const receipts = (await sql.query("SELECT image_id FROM seo_worker_image_receipts WHERE job_id=$1 AND lease_version=$2", [job.id, lease.leaseVersion])).rows;
          const images = input.stage === "customizerAudit" ? job.input.images.slice(0, 1) : job.input.images;
          if (images.some((image, index) => !receipts.some(receipt => receipt.image_id === (image.id || `image-${index + 1}`)))) throw new SeoWorkerError("IMAGE_VIEW_REQUIRED");
        }
        if (!["IN_PROGRESS", "NEEDS_CHANGES"].includes(job.status)) throw new SeoWorkerError("JOB_NOT_EDITABLE");
        if (digest(job.checkpoints) !== digest(input.expectedCheckpoints)) throw new SeoWorkerError("VERSION_CONFLICT");
        const stages = ["analysis", "research", "keywords", "submission"] as const;
        const stageIndex = input.stage === "customizerAudit" ? 2 : stages.indexOf(input.stage);
        if (input.stage !== "customizerAudit" && stages.slice(0, stageIndex).some(stage => !job.checkpoints[stage])) throw new SeoWorkerError("CHECKPOINT_REQUIRED");
        const isRepair = job.status === "NEEDS_CHANGES" && input.stage !== "customizerAudit";
        if (isRepair && Number(worker.repair_count) >= WORKER_DEFAULTS.maxRepairs) throw new SeoWorkerError("REPAIR_LIMIT_REACHED");
        const checkpoints = { ...job.checkpoints, [input.stage]: input.payload };
        if (input.stage === "customizerAudit") delete checkpoints.keywords;
        for (const later of stages.slice(stageIndex + 1)) delete checkpoints[later];
        const status = input.stage === "submission" ? "VALIDATING" : input.stage === "customizerAudit" ? job.status : "IN_PROGRESS";
        await sql.query("UPDATE gpt_jobs SET status=$2,payload=$3 WHERE id=$1", [job.id, status, JSON.stringify({ ...job, status, checkpoints, error: input.stage === "customizerAudit" ? job.error : undefined, updatedAt: this.now() })]);
        await sql.query(`UPDATE seo_worker_jobs SET state=$2,last_progress_at=$3,updated_at=$3,
          repair_count=repair_count+$4 WHERE job_id=$1`, [job.id, input.stage === "submission" ? "SUBMITTING" : "PROCESSING", this.now(), isRepair ? 1 : 0]);
        return { jobId: job.id, status };
      });
    });
  }

  async checkpointReceipt(token: string, lease: WorkerLease, requestId: string, payload: unknown): Promise<unknown | null> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.session(sql, principal, lease.sessionId);
      const row = (await sql.query("SELECT digest,response FROM seo_worker_requests WHERE scope=$1 AND request_id=$2", [`${principal.tokenId}:${lease.jobId}:${lease.leaseVersion}:checkpoint`, requestId])).rows[0];
      if (!row) return null;
      if (row.digest !== digest(payload)) throw new SeoWorkerError("IDEMPOTENCY_CONFLICT");
      await this.recordSubmissionReplay(sql, `${principal.tokenId}:checkpoint`, payload);
      return row.response;
    });
  }

  async recordImage(token: string, lease: WorkerLease, imageId: string, sha256: string): Promise<void> {
    await this.recordImagesBatch(token, lease, [{ imageId, sha256 }]);
  }

  async recordImagesBatch(
    token: string,
    lease: WorkerLease,
    receipts: readonly { readonly imageId: string; readonly sha256: string }[],
  ): Promise<void> {
    if (receipts.length === 0) return;
    await this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.assertLease(sql, principal, lease);
      const viewedAt = this.now();
      for (const receipt of receipts) {
        await sql.query(
          "INSERT INTO seo_worker_image_receipts(job_id,lease_version,image_id,sha256,viewed_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT(job_id,lease_version,image_id) DO UPDATE SET sha256=excluded.sha256,viewed_at=excluded.viewed_at",
          [lease.jobId, lease.leaseVersion, receipt.imageId, receipt.sha256, viewedAt],
        );
      }
      await sql.query(
        "UPDATE seo_worker_attempts SET mcp_calls=mcp_calls+1 WHERE job_id=$1 AND lease_version=$2 AND ended_at IS NULL",
        [lease.jobId, lease.leaseVersion],
      );
    });
  }

  async viewedImageIds(token: string, lease: WorkerLease): Promise<ReadonlySet<string>> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token, { readOnly: true });
      await this.assertLease(sql, principal, lease);
      const rows = (await sql.query(
        "SELECT image_id FROM seo_worker_image_receipts WHERE job_id=$1 AND lease_version=$2",
        [lease.jobId, lease.leaseVersion],
      )).rows;
      return new Set(rows.map(row => String(row.image_id)));
    });
  }

  async resetImageReceiptsForLease(token: string, lease: WorkerLease): Promise<void> {
    await this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.assertLease(sql, principal, lease);
      await sql.query(
        "DELETE FROM seo_worker_image_receipts WHERE job_id=$1 AND lease_version=$2",
        [lease.jobId, lease.leaseVersion],
      );
    });
  }

  async resolveWorkToken(token: string, workToken: string): Promise<{
    readonly principal: WorkerPrincipal;
    readonly lease: WorkerLease;
    readonly job: GptSeoJob;
    readonly repairCount: number;
  }> {
    const decoded = decodeWorkToken(workToken);
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      const workerRow = (await sql.query(
        `SELECT * FROM seo_worker_jobs WHERE lease_id=$1 AND lease_version=$2 AND token_id=$3 AND store_id=$4 AND worker_id=$5 FOR UPDATE`,
        [decoded.leaseId, decoded.leaseVersion, principal.tokenId, principal.storeId, principal.workerId],
      )).rows[0];
      if (!workerRow || Number(workerRow.expires_at) <= this.now() || Number(workerRow.last_progress_at) + WORKER_DEFAULTS.idleMs <= this.now()) {
        throw new SeoWorkerError("STALE_LEASE");
      }
      const lease = leaseOutput(workerRow);
      await this.session(sql, principal, lease.sessionId);
      const jobRow = (await sql.query("SELECT payload FROM gpt_jobs WHERE id=$1 AND store_id=$2", [lease.jobId, principal.storeId])).rows[0];
      if (!jobRow) throw new SeoWorkerError("JOB_NOT_FOUND");
      return {
        principal,
        lease,
        job: JSON.parse(String(jobRow.payload)) as GptSeoJob,
        repairCount: Number(workerRow.repair_count ?? 0),
      };
    });
  }

  async heartbeatWorkToken(token: string, workToken: string, requestId?: string): Promise<WorkerLease> {
    const decoded = decodeWorkToken(workToken);
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      const workerRow = (await sql.query(
        `SELECT * FROM seo_worker_jobs WHERE lease_id=$1 AND lease_version=$2 AND token_id=$3 AND store_id=$4 AND worker_id=$5 FOR UPDATE`,
        [decoded.leaseId, decoded.leaseVersion, principal.tokenId, principal.storeId, principal.workerId],
      )).rows[0];
      if (!workerRow) throw new SeoWorkerError("STALE_LEASE");
      const lease = leaseOutput(workerRow);
      await this.assertLease(sql, principal, lease);
      const renew = async (): Promise<WorkerLease> => {
        const updated = (await sql.query(
          "UPDATE seo_worker_jobs SET expires_at=LEAST($2,last_progress_at+$3),updated_at=$4 WHERE job_id=$1 RETURNING *",
          [
            lease.jobId,
            principal.expiresAt === null
              ? this.now() + WORKER_DEFAULTS.leaseMs
              : Math.min(this.now() + WORKER_DEFAULTS.leaseMs, principal.expiresAt),
            WORKER_DEFAULTS.idleMs,
            this.now(),
          ],
        )).rows[0];
        return leaseOutput(updated);
      };
      return requestId ? this.idempotent(sql, `${principal.tokenId}:heartbeat`, requestId, { workToken }, renew) : renew();
    });
  }

  async saveCombinedCheckpoints(
    token: string,
    lease: WorkerLease,
    input: {
      readonly requestId: string;
      readonly stages: Readonly<Partial<Record<GptStage, unknown>>>;
      readonly expectedCheckpoints: unknown;
      readonly requestPayload: unknown;
    },
  ): Promise<{ readonly jobId: string; readonly status: string; readonly repairCount: number }> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.session(sql, principal, lease.sessionId);
      const scope = `${principal.tokenId}:${lease.jobId}:${lease.leaseVersion}:checkpoint`;
      return this.idempotent(sql, scope, input.requestId, input.requestPayload, async () => {
        const worker = await this.assertLease(sql, principal, lease);
        const row = (await sql.query("SELECT payload FROM gpt_jobs WHERE id=$1 FOR UPDATE", [lease.jobId])).rows[0];
        if (!row) throw new SeoWorkerError("JOB_NOT_FOUND");
        const job = JSON.parse(String(row.payload)) as GptSeoJob;
        if ("analysis" in input.stages && input.stages.analysis !== undefined) {
          const receipts = (await sql.query(
            "SELECT image_id FROM seo_worker_image_receipts WHERE job_id=$1 AND lease_version=$2",
            [job.id, lease.leaseVersion],
          )).rows;
          if (job.input.images?.some((image, index) => !receipts.some(receipt => receipt.image_id === (image.id || `image-${index + 1}`)))) {
            throw new SeoWorkerError("IMAGE_VIEW_REQUIRED");
          }
        }
        if (!["IN_PROGRESS", "NEEDS_CHANGES"].includes(job.status)) throw new SeoWorkerError("JOB_NOT_EDITABLE");
        if (digest(job.checkpoints) !== digest(input.expectedCheckpoints)) throw new SeoWorkerError("VERSION_CONFLICT");

        const orderedStages = ["analysis", "research", "keywords", "submission"] as const;
        const checkpoints: Record<string, unknown> = { ...job.checkpoints };
        let earliestChangedIndex: number = orderedStages.length;
        let latestChangedIndex = -1;
        for (let idx = 0; idx < orderedStages.length; idx += 1) {
          const stageName = orderedStages[idx];
          if (stageName && stageName in input.stages && input.stages[stageName] !== undefined) {
            earliestChangedIndex = Math.min(earliestChangedIndex, idx);
            latestChangedIndex = Math.max(latestChangedIndex, idx);
            checkpoints[stageName] = input.stages[stageName];
          }
        }
        if (latestChangedIndex < 0) throw new SeoWorkerError("CHECKPOINT_REQUIRED");
        for (const later of orderedStages.slice(latestChangedIndex + 1)) {
          delete checkpoints[later];
        }
        for (const requiredBefore of orderedStages.slice(0, latestChangedIndex + 1)) {
          if (!checkpoints[requiredBefore]) throw new SeoWorkerError("CHECKPOINT_REQUIRED");
        }
        const isSubmitting = "submission" in input.stages && input.stages.submission !== undefined;
        const wasNeedsChanges = job.status === "NEEDS_CHANGES";
        if (wasNeedsChanges && Number(worker.repair_count) >= WORKER_DEFAULTS.maxRepairs) {
          throw new SeoWorkerError("REPAIR_LIMIT_REACHED");
        }
        const repairIncrement = wasNeedsChanges && isSubmitting ? 1 : 0;
        const nextRepairCount = Number(worker.repair_count ?? 0) + repairIncrement;
        const status = isSubmitting ? "VALIDATING" : "IN_PROGRESS";
        await sql.query(
          "UPDATE gpt_jobs SET status=$2,payload=$3 WHERE id=$1",
          [job.id, status, JSON.stringify({ ...job, status, checkpoints, error: undefined, updatedAt: this.now() })],
        );
        await sql.query(
          `UPDATE seo_worker_jobs SET state=$2,last_progress_at=$3,updated_at=$3,repair_count=repair_count+$4 WHERE job_id=$1`,
          [job.id, isSubmitting ? "SUBMITTING" : "PROCESSING", this.now(), repairIncrement],
        );
        await sql.query(
          "UPDATE seo_worker_attempts SET mcp_calls=mcp_calls+1 WHERE job_id=$1 AND lease_version=$2 AND ended_at IS NULL",
          [job.id, lease.leaseVersion],
        );
        return { jobId: job.id, status, repairCount: nextRepairCount };
      });
    });
  }

  async markInlineFinalized(token: string, lease: WorkerLease): Promise<WorkerRun> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await sql.query(
        "UPDATE seo_worker_attempts SET inline_finalized=true WHERE job_id=$1 AND lease_version=$2",
        [lease.jobId, lease.leaseVersion],
      );
      await this.reconcileInTransaction(sql, principal.storeId);
      return runOutput(await this.getRun(sql, principal, lease.runId));
    });
  }

  async recordAttemptUsage(
    token: string,
    jobId: string,
    leaseVersion: number,
    usage: Readonly<Record<string, number>>,
  ): Promise<void> {
    await this.database.transaction(async sql => {
      await this.authenticate(sql, token);
      await sql.query(
        "UPDATE seo_worker_attempts SET token_usage=$3::jsonb WHERE job_id=$1 AND lease_version=$2",
        [jobId, leaseVersion, JSON.stringify(usage)],
      );
    });
  }

  async renewLeaseActivity(token: string, lease: WorkerLease, ttlMs: number): Promise<WorkerLease> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.assertLease(sql, principal, lease);
      const targetExpiry = principal.expiresAt === null
        ? this.now() + ttlMs
        : Math.min(this.now() + ttlMs, principal.expiresAt);
      const updated = (await sql.query(
        "UPDATE seo_worker_jobs SET expires_at=LEAST($2,last_progress_at+$3),updated_at=$4 WHERE job_id=$1 RETURNING *",
        [lease.jobId, targetExpiry, WORKER_DEFAULTS.idleMs, this.now()],
      )).rows[0];
      return leaseOutput(updated);
    });
  }

  async heartbeatActiveTokenLease(token: string): Promise<WorkerLease | null> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      const active = (await sql.query(
        "SELECT * FROM seo_worker_jobs WHERE token_id=$1 AND store_id=$2 AND worker_id=$3 AND lease_id IS NOT NULL FOR UPDATE",
        [principal.tokenId, principal.storeId, principal.workerId],
      )).rows[0];
      if (!active) return null;
      if (Number(active.expires_at) <= this.now() || Number(active.last_progress_at) + WORKER_DEFAULTS.idleMs <= this.now()) {
        return null;
      }
      const targetExpiry = principal.expiresAt === null
        ? this.now() + WORKER_STAGE_LEASE_MS.reasoning
        : Math.min(this.now() + WORKER_STAGE_LEASE_MS.reasoning, principal.expiresAt);
      const updated = (await sql.query(
        "UPDATE seo_worker_jobs SET expires_at=LEAST($2,last_progress_at+$3),updated_at=$4 WHERE job_id=$1 RETURNING *",
        [active.job_id, targetExpiry, WORKER_DEFAULTS.idleMs, this.now()],
      )).rows[0];
      await sql.query("UPDATE seo_worker_sessions SET last_seen_at=$2 WHERE id=$1", [active.session_id, this.now()]);
      return leaseOutput(updated);
    });
  }

  async closeActiveTokenSession(token: string): Promise<{ closed: boolean }> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      const activeLeases = (await sql.query(
        "SELECT * FROM seo_worker_jobs WHERE token_id=$1 AND store_id=$2 AND worker_id=$3 AND lease_id IS NOT NULL FOR UPDATE",
        [principal.tokenId, principal.storeId, principal.workerId],
      )).rows;
      for (const row of activeLeases) {
        await this.endLease(sql, row, "WORKER_STOPPED", true);
      }
      await sql.query(
        "UPDATE seo_worker_runs SET state='PARTIAL',stop_reason='WORKER_STOPPED',updated_at=$3 WHERE store_id=$1 AND worker_id=$2 AND state='RUNNING'",
        [principal.storeId, principal.workerId, this.now()],
      );
      const closedSessions = await sql.query(
        "UPDATE seo_worker_sessions SET active=false WHERE token_id=$1 AND store_id=$2 AND worker_id=$3 AND active RETURNING id",
        [principal.tokenId, principal.storeId, principal.workerId],
      );
      return { closed: activeLeases.length > 0 || closedSessions.rows.length > 0 };
    });
  }

  async readLastAttemptMutation(
    token: string,
    workToken: string,
    mutationKey: string,
  ): Promise<unknown | null> {
    const decoded = decodeWorkToken(workToken);
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token, { readOnly: true });
      const row = (await sql.query(
        `SELECT a.last_mutation_response
         FROM seo_worker_attempts a
         JOIN seo_worker_jobs w ON w.job_id=a.job_id
         JOIN seo_worker_sessions s ON s.id=a.session_id
         WHERE a.lease_version=$1 AND w.lease_version=$1
           AND w.store_id=$2 AND w.worker_id=$3
           AND s.token_id=$4
           AND a.last_mutation_key=$5`,
        [decoded.leaseVersion, principal.storeId, principal.workerId, principal.tokenId, mutationKey],
      )).rows[0];
      return row?.last_mutation_response ?? null;
    });
  }

  async recordLastAttemptMutation(
    token: string,
    lease: WorkerLease,
    mutationKey: string,
    response: unknown,
  ): Promise<void> {
    await this.database.transaction(async sql => {
      await this.authenticate(sql, token);
      await sql.query(
        "UPDATE seo_worker_attempts SET last_mutation_key=$3,last_mutation_response=$4::jsonb WHERE job_id=$1 AND lease_version=$2",
        [lease.jobId, lease.leaseVersion, mutationKey, JSON.stringify(response)],
      );
    });
  }

  async claimWorkspace(
    token: string,
    input: {
      readonly requestId?: string;
      readonly storeId?: string;
      readonly targetCount?: number;
      readonly resumeRunId?: string;
      readonly finishCurrentRun?: boolean;
    },
  ): Promise<{
    readonly principal: WorkerPrincipal;
    readonly sessionId: string;
    readonly run: WorkerRun | null;
    readonly lease: WorkerLease | null;
    readonly stopReason?: string;
  }> {
    if (input.storeId !== undefined) requireLabel(input.storeId);
    if (input.resumeRunId !== undefined) requireLabel(input.resumeRunId);
    if (input.targetCount !== undefined) validateTargetCount(input.targetCount);
    return this.database.transaction(async sql => {
      let principal = await this.authenticate(sql, token);
      const executeClaim = async () => {
        await this.reconcileInTransaction(sql, principal.storeId);

        if (input.finishCurrentRun) {
          const running = (await sql.query(
            "SELECT * FROM seo_worker_runs WHERE store_id=$1 AND worker_id=$2 AND state='RUNNING' FOR UPDATE",
            [principal.storeId, principal.workerId],
          )).rows[0];
          if (running) {
            for (const row of (await sql.query("SELECT * FROM seo_worker_jobs WHERE run_id=$1 AND lease_id IS NOT NULL FOR UPDATE", [running.id])).rows) {
              await this.endLease(sql, row, "RUN_STOPPED", true);
            }
            const stopped = (await sql.query(
              "UPDATE seo_worker_runs SET state='PARTIAL',stop_reason='OPERATOR_STOPPED',updated_at=$2 WHERE id=$1 RETURNING *",
              [running.id, this.now()],
            )).rows[0];
            return { principal, sessionId: String(running.session_id), run: runOutput(stopped), lease: null, stopReason: "OPERATOR_STOPPED" };
          }
          return { principal, sessionId: "", run: null, lease: null, stopReason: "NO_ACTIVE_RUN" };
        }

        if (input.storeId && input.storeId !== principal.storeId) {
          if (!principal.allStores && !principal.storeIds.includes(input.storeId)) {
            throw new SeoWorkerError("STORE_NOT_AUTHORIZED");
          }
          const busy = (await sql.query(
            `SELECT 1 FROM seo_worker_jobs WHERE token_id=$1 AND lease_id IS NOT NULL
             UNION ALL SELECT 1 FROM seo_worker_runs WHERE state='RUNNING'
             AND session_id IN (SELECT id FROM seo_worker_sessions WHERE token_id=$1) LIMIT 1`,
            [principal.tokenId],
          )).rows;
          if (busy.length) throw new SeoWorkerError("WORKER_BUSY_FINISH_RUN_FIRST");
          await sql.query("UPDATE seo_worker_sessions SET active=false WHERE token_id=$1", [principal.tokenId]);
          await sql.query("UPDATE seo_worker_tokens SET selected_store_id=$2 WHERE id=$1", [principal.tokenId, input.storeId]);
          principal = { ...principal, storeId: input.storeId };
          await this.reconcileInTransaction(sql, principal.storeId);
        }

        const enabled = (await sql.query("SELECT enabled FROM seo_worker_stores WHERE store_id=$1", [principal.storeId])).rows[0];
        if (!enabled?.enabled) throw new SeoWorkerError("WORKER_STORE_DISABLED");

        await this.recoverInTransaction(sql);

        let sessionRow = (await sql.query(
          "SELECT * FROM seo_worker_sessions WHERE store_id=$1 AND worker_id=$2 AND active FOR UPDATE",
          [principal.storeId, principal.workerId],
        )).rows[0];
        let sessionId: string;
        if (sessionRow && String(sessionRow.token_id) === principal.tokenId) {
          sessionId = String(sessionRow.id);
          await sql.query("UPDATE seo_worker_sessions SET last_seen_at=$2 WHERE id=$1", [sessionId, this.now()]);
        } else {
          if (sessionRow) {
            for (const oldLease of (await sql.query("SELECT * FROM seo_worker_jobs WHERE session_id=$1 AND lease_id IS NOT NULL FOR UPDATE", [sessionRow.id])).rows) {
              await this.endLease(sql, oldLease, "SESSION_REPLACED", true);
            }
            await sql.query("UPDATE seo_worker_sessions SET active=false WHERE id=$1", [sessionRow.id]);
            await sql.query("UPDATE seo_worker_runs SET state='PARTIAL',stop_reason='SESSION_REPLACED',updated_at=$2 WHERE session_id=$1 AND state='RUNNING'", [sessionRow.id, this.now()]);
          }
          sessionId = randomUUID();
          await sql.query(
            "INSERT INTO seo_worker_sessions(id,token_id,store_id,worker_id,active,created_at,last_seen_at) VALUES ($1,$2,$3,$4,true,$5,$5)",
            [sessionId, principal.tokenId, principal.storeId, principal.workerId, this.now()],
          );
        }

        let runRow: Record<string, unknown> | undefined;
        if (input.resumeRunId) {
          const targetRun = await this.getRun(sql, principal, input.resumeRunId);
          if (targetRun.state === "COMPLETED") {
            return { principal, sessionId, run: runOutput(targetRun), lease: null, stopReason: "TARGET_REACHED" };
          }
          const otherActive = (await sql.query(
            "SELECT id FROM seo_worker_runs WHERE store_id=$1 AND worker_id=$2 AND state='RUNNING' AND id!=$3",
            [principal.storeId, principal.workerId, input.resumeRunId],
          )).rows[0];
          if (otherActive) throw new SeoWorkerError("RUN_ALREADY_ACTIVE");
          for (const stale of (await sql.query(
            "SELECT * FROM seo_worker_jobs WHERE run_id=$1 AND session_id!=$2 AND lease_id IS NOT NULL FOR UPDATE",
            [input.resumeRunId, sessionId],
          )).rows) {
            await this.endLease(sql, stale, "SESSION_REPLACED", true);
          }
          runRow = (await sql.query(
            "UPDATE seo_worker_runs SET state='RUNNING',stop_reason=NULL,session_id=$2,updated_at=$3 WHERE id=$1 RETURNING *",
            [input.resumeRunId, sessionId, this.now()],
          )).rows[0];
        } else {
          runRow = (await sql.query(
            "SELECT * FROM seo_worker_runs WHERE store_id=$1 AND worker_id=$2 AND state='RUNNING' FOR UPDATE",
            [principal.storeId, principal.workerId],
          )).rows[0];
          if (runRow && String(runRow.session_id) !== sessionId) {
            runRow = (await sql.query(
              "UPDATE seo_worker_runs SET session_id=$2,updated_at=$3 WHERE id=$1 RETURNING *",
              [runRow.id, sessionId, this.now()],
            )).rows[0];
          }
          if (!runRow) {
            if (input.targetCount === undefined) throw new SeoWorkerError("INVALID_TARGET");
            runRow = (await sql.query(
              `INSERT INTO seo_worker_runs(id,store_id,worker_id,session_id,target,state,created_at,updated_at)
               VALUES ($1,$2,$3,$4,$5,'RUNNING',$6,$6) RETURNING *`,
              [randomUUID(), principal.storeId, principal.workerId, sessionId, input.targetCount, this.now()],
            )).rows[0];
          }
        }

        const run = runOutput(runRow);
        if (run.state !== "RUNNING" || run.successful >= run.target) {
          return { principal, sessionId, run, lease: null, stopReason: run.stopReason ?? "TARGET_REACHED" };
        }

        const existingLeaseRow = (await sql.query(
          "SELECT * FROM seo_worker_jobs WHERE store_id=$1 AND worker_id=$2 AND lease_id IS NOT NULL FOR UPDATE",
          [principal.storeId, principal.workerId],
        )).rows[0];
        if (existingLeaseRow) {
          if (String(existingLeaseRow.run_id) === run.id && String(existingLeaseRow.session_id) === sessionId) {
            return { principal, sessionId, run, lease: leaseOutput(existingLeaseRow) };
          }
          throw new SeoWorkerError("LEASE_ALREADY_ACTIVE");
        }

        if (principal.expiresAt !== null && principal.expiresAt - this.now() < WORKER_DEFAULTS.leaseMs) {
          throw new SeoWorkerError("TOKEN_EXPIRING_SOON");
        }
        const reservations = await hasCliReservations(sql);
        const candidate = (await sql.query(
          `SELECT w.* FROM seo_worker_jobs w JOIN gpt_jobs j ON j.id=w.job_id
           WHERE w.store_id=$1 AND w.state='READY' AND j.status='PENDING' AND j.provider='codex_mcp'
           AND COALESCE(j.payload::jsonb->>'queueArchivedAt','')='' AND ($2::text IS NULL OR j.id=$2)
           ${reservations ? CLAIM_OUTSIDE_OTHER_BATCHES : ""}
           ORDER BY j.created_at,j.id LIMIT 1 FOR UPDATE OF w,j SKIP LOCKED`,
          reservations ? [principal.storeId, null, principal.tokenId] : [principal.storeId, null],
        )).rows[0];

        if (!candidate) {
          const counts = (await sql.query(
            `SELECT w.state,count(*) AS count FROM seo_worker_jobs w JOIN gpt_jobs j ON j.id=w.job_id
             WHERE w.store_id=$1 AND j.provider='codex_mcp' AND COALESCE(j.payload::jsonb->>'queueArchivedAt','')=''
             AND (w.state!='READY' OR j.status='PENDING') GROUP BY w.state`,
            [principal.storeId],
          )).rows;
          const retrying = counts.some(row => row.state === "RETRY_WAIT");
          const busy = counts.some(row => ["READY", "LEASED", "PROCESSING", "SUBMITTING"].includes(String(row.state)));
          const stopReason = busy ? "JOBS_BUSY" : retrying ? "RETRY_PENDING" : "QUEUE_EXHAUSTED";
          const pausedRun = (await sql.query(
            "UPDATE seo_worker_runs SET state='PARTIAL',stop_reason=$2,updated_at=$3 WHERE id=$1 RETURNING *",
            [run.id, stopReason, this.now()],
          )).rows[0];
          return { principal, sessionId, run: runOutput(pausedRun), lease: null, stopReason };
        }

        const leaseId = randomUUID();
        const expiresAt = principal.expiresAt === null
          ? this.now() + WORKER_STAGE_LEASE_MS.reasoning
          : Math.min(this.now() + WORKER_STAGE_LEASE_MS.reasoning, principal.expiresAt);
        const updated = (await sql.query(
          `UPDATE seo_worker_jobs SET state='LEASED',attempt_count=attempt_count+1,
           repair_count=0,lease_version=lease_version+1,lease_id=$2,session_id=$3,run_id=$4,token_id=$5,
           expires_at=$6,last_progress_at=$7,updated_at=$7,retry_at=NULL,last_error_code=NULL,worker_id=$8
           WHERE job_id=$1 RETURNING *`,
          [candidate.job_id, leaseId, sessionId, run.id, principal.tokenId, expiresAt, this.now(), principal.workerId],
        )).rows[0];
        await sql.query(
          `INSERT INTO seo_worker_attempts(id,job_id,session_id,run_id,lease_version,started_at,mcp_calls)
           VALUES ($1,$2,$3,$4,$5,$6,1)`,
          [randomUUID(), candidate.job_id, sessionId, run.id, updated.lease_version, this.now()],
        );
        await this.projectStatus(sql, String(candidate.job_id), "IN_PROGRESS");
        return { principal, sessionId, run, lease: leaseOutput(updated) };
      };
      return input.requestId
        ? this.idempotent(sql, `${principal.tokenId}:workspace`, input.requestId, input, executeClaim)
        : executeClaim();
    });
  }

  async jobResult(token: string, jobId: string): Promise<{ jobId: string; status: string; sourceIdentity: string; sourceAsin?: string; checkpoint: string; hasCheckpoint: boolean; repairCount: number; error?: string }> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      const row = (await sql.query(`SELECT j.status,j.payload,w.repair_count FROM gpt_jobs j JOIN seo_worker_jobs w ON w.job_id=j.id
        WHERE w.job_id=$1 AND w.store_id=$2 AND w.worker_id=$3`, [jobId, principal.storeId, principal.workerId])).rows[0];
      if (!row) throw new SeoWorkerError("JOB_NOT_FOUND");
      const job = JSON.parse(String(row.payload)) as GptSeoJob;
      const { sourceAsin } = buildQueueDisplay(job);
      const validationError = row.status === "NEEDS_CHANGES" && job.error
        ? safeValidationError(job.error)
        : "";
      return {
        jobId,
        status: String(row.status),
        sourceIdentity: job.sourceIdentity,
        ...(sourceAsin ? { sourceAsin } : {}),
        hasCheckpoint: Object.keys(job.checkpoints ?? {}).length > 0,
        checkpoint: digest(job.checkpoints ?? {}),
        repairCount: Number(row.repair_count ?? 0),
        ...(job.error
          ? {
              error: validationError
                ? `VALIDATION_FAILED: ${validationError}`
                : "VALIDATION_FAILED: revise grounded SEO/AEO output or request operator review.",
            }
          : {}),
      };
    });
  }

  private async session(sql: WorkerSql, principal: WorkerPrincipal, sessionId: string): Promise<void> {
    const row = (await sql.query(`SELECT id FROM seo_worker_sessions WHERE id=$1 AND token_id=$2
      AND store_id=$3 AND worker_id=$4 AND active FOR UPDATE`, [sessionId, principal.tokenId, principal.storeId, principal.workerId])).rows[0];
    if (!row) throw new SeoWorkerError("STALE_SESSION");
    await sql.query("UPDATE seo_worker_sessions SET last_seen_at=$2 WHERE id=$1", [sessionId, this.now()]);
  }

  private async idempotent<T>(sql: WorkerSql, scope: string, requestId: string, payload: unknown, operation: () => Promise<T>): Promise<T> {
    requireLabel(requestId);
    const fingerprint = digest(payload);
    const previous = (await sql.query("SELECT digest,response FROM seo_worker_requests WHERE scope=$1 AND request_id=$2", [scope, requestId])).rows[0];
    if (previous) {
      if (previous.digest !== fingerprint) throw new SeoWorkerError("IDEMPOTENCY_CONFLICT");
      await this.recordSubmissionReplay(sql, scope, payload);
      return previous.response as T;
    }
    const output = await operation();
    await sql.query("INSERT INTO seo_worker_requests(scope,request_id,digest,response) VALUES ($1,$2,$3,$4::jsonb)",
      [scope, requestId, fingerprint, JSON.stringify(output)]);
    return output;
  }

  private async recordSubmissionReplay(sql: WorkerSql, scope: string, payload: unknown): Promise<void> {
    if (!payload || typeof payload !== "object" || !("stage" in payload) || payload.stage !== "submission") return;
    await sql.query(`INSERT INTO seo_worker_metric_events(id,store_id,kind,occurred_at)
      SELECT $1,store_id,'DUPLICATE_SUBMISSION',$2 FROM seo_worker_tokens WHERE id=$3`, [randomUUID(), this.now(), scope.split(":")[0]]);
  }

  async register(token: string, requestId: string): Promise<{ sessionId: string }> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      return this.idempotent(sql, `${principal.tokenId}:register`, requestId, principal.allStores || principal.storeIds.length > 1 ? { storeId: principal.storeId } : {}, async () => {
        const existing = (await sql.query("SELECT id FROM seo_worker_sessions WHERE store_id=$1 AND worker_id=$2 AND active FOR UPDATE", [principal.storeId, principal.workerId])).rows[0];
        if (existing) {
          for (const lease of (await sql.query("SELECT * FROM seo_worker_jobs WHERE session_id=$1 AND lease_id IS NOT NULL FOR UPDATE", [existing.id])).rows) {
            await this.endLease(sql, lease, "SESSION_REPLACED", true);
          }
          await sql.query("UPDATE seo_worker_sessions SET active=false WHERE id=$1", [existing.id]);
          await sql.query("UPDATE seo_worker_runs SET state='PARTIAL',stop_reason='SESSION_REPLACED',updated_at=$2 WHERE session_id=$1 AND state='RUNNING'", [existing.id, this.now()]);
        }
        const sessionId = randomUUID();
        await sql.query(`INSERT INTO seo_worker_sessions(id,token_id,store_id,worker_id,active,created_at,last_seen_at)
          VALUES ($1,$2,$3,$4,true,$5,$5)`, [sessionId, principal.tokenId, principal.storeId, principal.workerId, this.now()]);
        return { sessionId };
      });
    });
  }

  async startRun(token: string, sessionId: string, target: number, requestId: string): Promise<WorkerRun> {
    validateTargetCount(target);
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.session(sql, principal, sessionId);
      return this.idempotent(sql, `${sessionId}:start`, requestId, { target }, async () => {
        const active = (await sql.query("SELECT id FROM seo_worker_runs WHERE store_id=$1 AND worker_id=$2 AND state='RUNNING'", [principal.storeId, principal.workerId])).rows[0];
        if (active) throw new SeoWorkerError("RUN_ALREADY_ACTIVE");
        const rows = await sql.query(`INSERT INTO seo_worker_runs(id,store_id,worker_id,session_id,target,state,created_at,updated_at)
          VALUES ($1,$2,$3,$4,$5,'RUNNING',$6,$6) RETURNING *`, [randomUUID(), principal.storeId, principal.workerId, sessionId, target, this.now()]);
        return runOutput(rows.rows[0]);
      });
    });
  }

  private async getRun(sql: WorkerSql, principal: WorkerPrincipal, runId: string): Promise<Record<string, unknown>> {
    const run = (await sql.query("SELECT * FROM seo_worker_runs WHERE id=$1 AND store_id=$2 AND worker_id=$3 FOR UPDATE", [runId, principal.storeId, principal.workerId])).rows[0];
    if (!run) throw new SeoWorkerError("RUN_NOT_FOUND");
    return run;
  }

  async runStatus(token: string, runId: string): Promise<WorkerRun> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      // Reconcile only after authorization; never report accepted submissions as success.
      await this.reconcileInTransaction(sql, principal.storeId);
      return runOutput(await this.getRun(sql, principal, runId));
    });
  }

  async finishRun(token: string, sessionId: string, runId: string, requestId: string): Promise<WorkerRun> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.session(sql, principal, sessionId);
      return this.idempotent(sql, `${sessionId}:finish`, requestId, { runId }, async () => {
        await this.reconcileInTransaction(sql, principal.storeId);
        const run = await this.getRun(sql, principal, runId);
        if (run.session_id !== sessionId) throw new SeoWorkerError("STALE_SESSION");
        if (run.state === "COMPLETED") return runOutput(run);
        for (const row of (await sql.query("SELECT * FROM seo_worker_jobs WHERE run_id=$1 AND lease_id IS NOT NULL FOR UPDATE", [runId])).rows) await this.endLease(sql, row, "RUN_STOPPED", true);
        const updated = (await sql.query("UPDATE seo_worker_runs SET state='PARTIAL',stop_reason='OPERATOR_STOPPED',updated_at=$2 WHERE id=$1 RETURNING *", [runId, this.now()])).rows[0];
        return runOutput(updated);
      });
    });
  }

  async cutoverReport(storeId: string): Promise<{
    activeBatches: string[]; unfinishedJobs: string[]; duplicateProducts: { productKey: string; jobIds: string[] }[];
  }> {
    requireLabel(storeId);
    return this.read(async sql => {
      const batches = (await sql.query("SELECT id FROM gpt_batches WHERE store_id=$1 AND provider='codex_mcp' AND active=1 AND expires_at>$2", [storeId, this.now()])).rows;
      const jobs = (await sql.query(`SELECT j.payload FROM gpt_jobs j LEFT JOIN gpt_sync s ON s.job_id=j.id
        LEFT JOIN gpt_review_state r ON r.job_id=j.id WHERE j.store_id=$1 AND j.status!='CANCELLED'
        AND COALESCE(s.status,'')!='SYNCED' AND COALESCE(r.payload::jsonb->>'reviewDecision','')!='rejected'`, [storeId])).rows.map(row => JSON.parse(String(row.payload)) as GptSeoJob);
      const products = new Map<string, string[]>();
      for (const job of jobs) {
        const key = getWorkerProductKey(job.execution);
        products.set(key, [...products.get(key) ?? [], job.id]);
      }
      return { activeBatches: batches.map(row => String(row.id)),
        unfinishedJobs: jobs.filter(job => job.settings.provider === "codex_mcp" && ["IN_PROGRESS", "VALIDATING", "NEEDS_CHANGES"].includes(job.status)).map(job => job.id),
        duplicateProducts: [...products].filter(([, ids]) => ids.length > 1).map(([productKey, jobIds]) => ({ productKey, jobIds })) };
    });
  }

  async disableClaims(storeId: string): Promise<void> {
    await this.database.transaction(async sql => { await sql.query("UPDATE seo_worker_stores SET enabled=false WHERE store_id=$1", [storeId]); });
  }

  async resumeRun(token: string, sessionId: string, runId: string, requestId?: string): Promise<WorkerRun> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.session(sql, principal, sessionId);
      const resume = async (): Promise<WorkerRun> => {
      const run = await this.getRun(sql, principal, runId);
      if (run.state === "COMPLETED") return runOutput(run);
      const other = (await sql.query("SELECT id FROM seo_worker_runs WHERE store_id=$1 AND worker_id=$2 AND state='RUNNING' AND id!=$3", [principal.storeId, principal.workerId, runId])).rows[0];
      if (other) throw new SeoWorkerError("RUN_ALREADY_ACTIVE");
      for (const lease of (await sql.query("SELECT * FROM seo_worker_jobs WHERE run_id=$1 AND session_id!=$2 AND lease_id IS NOT NULL FOR UPDATE", [runId, sessionId])).rows) {
        await this.endLease(sql, lease, "SESSION_REPLACED", true);
      }
      const updated = await sql.query("UPDATE seo_worker_runs SET state='RUNNING',stop_reason=NULL,session_id=$2,updated_at=$3 WHERE id=$1 RETURNING *", [runId, sessionId, this.now()]);
      return runOutput(updated.rows[0]);
      };
      return requestId ? this.idempotent(sql, `${sessionId}:resume`, requestId, { runId }, resume) : resume();
    });
  }

  /** Called only after operator-controlled cutover has drained legacy leases. */
  async enableStore(storeId: string): Promise<{ imported: number }> {
    requireLabel(storeId);
    return this.database.transaction(async sql => {
      const converted = (await sql.query("SELECT store_id FROM seo_worker_stores WHERE store_id=$1 FOR UPDATE", [storeId])).rows[0];
      const live = (await sql.query("SELECT id FROM gpt_batches WHERE store_id=$1 AND provider='codex_mcp' AND active=1 AND expires_at>$2", [storeId, this.now()])).rows;
      if (!converted && live.length) throw new SeoWorkerError("LEGACY_BATCH_ACTIVE");
      const active = (await sql.query(`SELECT payload FROM gpt_jobs WHERE store_id=$1 AND provider='codex_mcp'
        AND status IN ('IN_PROGRESS','VALIDATING') FOR UPDATE`, [storeId])).rows;
      if (!converted && active.length) throw new SeoWorkerError("LEGACY_JOB_NOT_DRAINED");
      for (const row of active) migrateLegacyWorkerJob(JSON.parse(String(row.payload)) as GptSeoJob);
      const rows = (await sql.query(`SELECT j.payload,w.job_id AS worker_job_id FROM gpt_jobs j LEFT JOIN gpt_sync s ON s.job_id=j.id
        LEFT JOIN gpt_review_state r ON r.job_id=j.id
        LEFT JOIN seo_worker_jobs w ON w.job_id=j.id
        WHERE j.store_id=$1 AND j.status IN ('PENDING','WAITING_INPUT','NEEDS_CHANGES') AND COALESCE(s.status,'')!='SYNCED'
        AND COALESCE(r.payload::jsonb->>'reviewDecision','')!='rejected'`, [storeId])).rows;
      const identities = new Set<string>();
      const migrations = rows.map(row => ({ ...migrateLegacyWorkerJob(JSON.parse(String(row.payload)) as GptSeoJob), hasWorker: row.worker_job_id !== null }));
      for (const { job } of migrations) {
        const key = getWorkerProductKey(job.execution);
        if (identities.has(key)) throw new SeoWorkerError("DUPLICATE_ACTIVE_PRODUCT");
        identities.add(key);
      }
      let imported = 0;
      for (const migration of migrations) {
        const { job } = migration;
        if (migration.migrated) {
          await sql.query("UPDATE gpt_jobs SET status='PENDING',payload=$2 WHERE id=$1", [job.id, JSON.stringify(job)]);
          await sql.query("INSERT INTO gpt_audit(store_id,event,created_at) VALUES ($1,$2,$3)", [storeId, `JOB_INPUT_V2_MIGRATED:${job.id}`, this.now()]);
          imported++;
        }
        await sql.query(`INSERT INTO seo_worker_jobs(job_id,store_id,product_key,state,updated_at)
          VALUES ($1,$2,$3,'READY',$4) ON CONFLICT(job_id) DO NOTHING`, [job.id, storeId, getWorkerProductKey(job.execution), this.now()]);
        if (!migration.migrated && !migration.hasWorker) imported++;
      }
      await sql.query("INSERT INTO seo_worker_stores(store_id,enabled) VALUES ($1,true) ON CONFLICT(store_id) DO UPDATE SET enabled=true", [storeId]);
      return { imported };
    });
  }

  async enableStoreRaw(storeId: string): Promise<void> {
    requireLabel(storeId);
    await this.database.transaction(async sql => {
      await sql.query("INSERT INTO seo_worker_stores(store_id,enabled) VALUES ($1,true) ON CONFLICT(store_id) DO UPDATE SET enabled=true", [storeId]);
    });
  }

  async cliJobState(storeId: string, jobId: string): Promise<{ state: string; runId: string | null; errorCode?: string }> {
    return this.read(async sql => {
      const row = (await sql.query(`SELECT w.state,w.run_id,w.last_error_code FROM seo_worker_jobs w JOIN gpt_jobs j ON j.id=w.job_id
        WHERE w.store_id=$1 AND w.job_id=$2 AND j.provider='codex_mcp' AND COALESCE(j.payload::jsonb->>'queueArchivedAt','')=''`,
      [storeId, jobId])).rows[0];
      return { state: row ? String(row.state) : "REMOVED", runId: row?.run_id ? String(row.run_id) : null,
        ...(typeof row?.last_error_code === "string" ? { errorCode: row.last_error_code } : {}) };
    });
  }

  async cliReservationOwners(storeId: string, jobId?: string): Promise<ReadonlyMap<string, string>> {
    return this.read(async sql => {
      if (!await hasCliReservations(sql)) return new Map();
      const { rows } = await sql.query("SELECT job_id,batch_id FROM seo_cli_reservations WHERE store=$1 AND ($2::text IS NULL OR job_id=$2)", [storeId, jobId ?? null]);
      return new Map(rows.map(row => [String(row.job_id), String(row.batch_id)]));
    });
  }

  async cliAvailability(storeId: string, mode: "waiting" | "attention", query: string): Promise<{total: number; assigned: number; available: number}> {
    return this.read(async sql => {
      const enabled = (await sql.query("SELECT enabled FROM seo_worker_stores WHERE store_id=$1", [storeId])).rows[0];
      if (!enabled?.enabled) throw new SeoWorkerError("WORKER_STORE_DISABLED");
      const assigned = await hasCliReservations(sql)
        ? "count(r.job_id) AS assigned FROM candidates LEFT JOIN seo_cli_reservations r ON r.store=$1 AND r.job_id=candidates.id"
        : "0 AS assigned FROM candidates";
      const { rows } = await sql.query(`WITH candidates AS (SELECT j.id ${CLI_CANDIDATES_FROM})
        SELECT count(*) AS total, ${assigned}`, [storeId, mode, "", query.trim()]);
      const total = Number(rows[0].total);
      const reserved = Number(rows[0].assigned);
      return { total, assigned: reserved, available: total - reserved };
    });
  }

  async cliCandidates(storeId: string, mode: "waiting" | "attention", query: string, jobId: string, quantity?: number): Promise<string[]> {
    return this.read(async sql => {
      const enabled = (await sql.query("SELECT enabled FROM seo_worker_stores WHERE store_id=$1", [storeId])).rows[0];
      if (!enabled?.enabled) throw new SeoWorkerError("WORKER_STORE_DISABLED");
      const limitFree = quantity !== undefined && await hasCliReservations(sql);
      const free = limitFree ? "AND NOT EXISTS (SELECT 1 FROM seo_cli_reservations r WHERE r.store=$1 AND r.job_id=j.id)" : "";
      const rows = await sql.query(`SELECT j.id ${CLI_CANDIDATES_FROM} ${free}
        ORDER BY j.created_at,j.id LIMIT $5`, [storeId, mode, jobId, query.trim(), limitFree ? quantity : null]);
      return rows.rows.map(row => String(row.id));
    });
  }

  async claim(token: string, sessionId: string, runId: string, requestId: string, jobId?: string): Promise<{ lease: WorkerLease | null; stopReason?: string }> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.session(sql, principal, sessionId);
      const enabled = (await sql.query("SELECT enabled FROM seo_worker_stores WHERE store_id=$1", [principal.storeId])).rows[0];
      if (!enabled?.enabled) throw new SeoWorkerError("WORKER_STORE_DISABLED");
      await this.recoverInTransaction(sql);
      const run = await this.getRun(sql, principal, runId);
      if (run.session_id !== sessionId) throw new SeoWorkerError("STALE_SESSION");
      return this.idempotent(sql, `${sessionId}:claim`, requestId, jobId ? { runId, jobId } : { runId }, async () => {
        if (run.state !== "RUNNING") return { lease: null, stopReason: String(run.stop_reason || "RUN_NOT_RUNNING") };
        if (principal.expiresAt !== null && principal.expiresAt - this.now() < WORKER_DEFAULTS.leaseMs) throw new SeoWorkerError("TOKEN_EXPIRING_SOON");
        const existing = (await sql.query("SELECT * FROM seo_worker_jobs WHERE store_id=$1 AND worker_id=$2 AND lease_id IS NOT NULL", [principal.storeId, principal.workerId])).rows[0];
        if (existing) throw new SeoWorkerError("LEASE_ALREADY_ACTIVE");
        const reservations = await hasCliReservations(sql);
        const candidate = (await sql.query(`SELECT w.* FROM seo_worker_jobs w JOIN gpt_jobs j ON j.id=w.job_id
          WHERE w.store_id=$1 AND w.state='READY' AND j.status='PENDING' AND j.provider='codex_mcp'
          AND COALESCE(j.payload::jsonb->>'queueArchivedAt','')='' AND ($2::text IS NULL OR j.id=$2)
          ${reservations ? CLAIM_OUTSIDE_OTHER_BATCHES : ""}
          ORDER BY j.created_at,j.id LIMIT 1 FOR UPDATE OF w,j SKIP LOCKED`,
        reservations ? [principal.storeId, jobId ?? null, principal.tokenId] : [principal.storeId, jobId ?? null])).rows[0];
        if (!candidate) {
          if (jobId) return { lease: null, stopReason: "JOB_UNAVAILABLE" };
          const counts = (await sql.query(`SELECT w.state,count(*) AS count FROM seo_worker_jobs w JOIN gpt_jobs j ON j.id=w.job_id
            WHERE w.store_id=$1 AND j.provider='codex_mcp' AND COALESCE(j.payload::jsonb->>'queueArchivedAt','')=''
            AND (w.state!='READY' OR j.status='PENDING') GROUP BY w.state`, [principal.storeId])).rows;
          const retrying = counts.some(row => row.state === "RETRY_WAIT");
          const busy = counts.some(row => ["READY", "LEASED", "PROCESSING", "SUBMITTING"].includes(String(row.state)));
          const stopReason = busy ? "JOBS_BUSY" : retrying ? "RETRY_PENDING" : "QUEUE_EXHAUSTED";
          await sql.query("UPDATE seo_worker_runs SET state='PARTIAL',stop_reason=$2,updated_at=$3 WHERE id=$1", [runId, stopReason, this.now()]);
          return { lease: null, stopReason };
        }
        const leaseId = randomUUID();
        const updated = (await sql.query(`UPDATE seo_worker_jobs SET state='LEASED',attempt_count=attempt_count+1,
          repair_count=0,lease_version=lease_version+1,lease_id=$2,session_id=$3,run_id=$4,token_id=$5,
          expires_at=$6,last_progress_at=$7,updated_at=$7,retry_at=NULL,last_error_code=NULL,worker_id=$8 WHERE job_id=$1 RETURNING *`,
        [candidate.job_id, leaseId, sessionId, runId, principal.tokenId, principal.expiresAt === null
          ? this.now() + WORKER_DEFAULTS.leaseMs
          : Math.min(this.now() + WORKER_DEFAULTS.leaseMs, principal.expiresAt), this.now(), principal.workerId])).rows[0];
        await sql.query(`INSERT INTO seo_worker_attempts(id,job_id,session_id,run_id,lease_version,started_at)
          VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), candidate.job_id, sessionId, runId, updated.lease_version, this.now()]);
        await this.projectStatus(sql, String(candidate.job_id), "IN_PROGRESS");
        return { lease: leaseOutput(updated) };
      });
    }, runId);
  }

  private async assertLease(sql: WorkerSql, principal: WorkerPrincipal, lease: WorkerLease): Promise<Record<string, unknown>> {
    await this.session(sql, principal, lease.sessionId);
    const row = (await sql.query(`SELECT * FROM seo_worker_jobs WHERE job_id=$1 AND store_id=$2
      AND session_id=$3 AND run_id=$4 AND lease_id=$5 AND lease_version=$6 AND token_id=$7 FOR UPDATE`,
    [lease.jobId, principal.storeId, lease.sessionId, lease.runId, lease.leaseId, lease.leaseVersion, principal.tokenId])).rows[0];
    if (!row || Number(row.expires_at) <= this.now() || Number(row.last_progress_at) + WORKER_DEFAULTS.idleMs <= this.now()) throw new SeoWorkerError("STALE_LEASE");
    return row;
  }

  async heartbeat(token: string, lease: WorkerLease, requestId?: string): Promise<WorkerLease> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.assertLease(sql, principal, lease);
      const renew = async (): Promise<WorkerLease> => {
      const updated = (await sql.query("UPDATE seo_worker_jobs SET expires_at=LEAST($2,last_progress_at+$3),updated_at=$4 WHERE job_id=$1 RETURNING *",
        [lease.jobId, principal.expiresAt === null ? this.now() + WORKER_DEFAULTS.leaseMs
          : Math.min(this.now() + WORKER_DEFAULTS.leaseMs, principal.expiresAt), WORKER_DEFAULTS.idleMs, this.now()])).rows[0];
      return leaseOutput(updated);
      };
      return requestId ? this.idempotent(sql, `${principal.tokenId}:heartbeat`, requestId, { lease }, renew) : renew();
    });
  }

  /** The callback is trusted server-side validation, never arbitrary MCP-provided code. */
  async withLease<T>(token: string, lease: WorkerLease, operation: (sql: WorkerSql, principal: WorkerPrincipal) => Promise<T>): Promise<T> {
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.assertLease(sql, principal, lease);
      const output = await operation(sql, principal);
      await sql.query("UPDATE seo_worker_jobs SET last_progress_at=$2,updated_at=$2 WHERE job_id=$1", [lease.jobId, this.now()]);
      return output;
    });
  }

  private async projectStatus(sql: WorkerSql, jobId: string, status: string,
    collections?: { readonly titles: readonly string[]; readonly rules: readonly string[] }): Promise<void> {
    const update = { status, updatedAt: this.now(),
      ...(collections?.titles.length ? { classificationCollectionTitles: collections.titles } : {}),
      ...(collections?.rules.length ? { classificationCollectionRules: collections.rules } : {}) };
    await sql.query(`UPDATE gpt_jobs SET status=$2,
      payload=((payload::jsonb - 'classificationCollectionTitles' - 'classificationCollectionRules') || $3::jsonb)::text WHERE id=$1`,
      [jobId, status, JSON.stringify(update)]);
  }

  private async endLease(sql: WorkerSql, row: Record<string, unknown>, code: string, retryable: boolean,
    collections?: { readonly titles: readonly string[]; readonly rules: readonly string[] }): Promise<void> {
    if (await this.settleReview(sql, row)) return;
    // The finalizer has committed a draft. Only the delivery outbox may retry now;
    // generating another draft here would duplicate work after a delivery timeout.
    const draft = (await sql.query("SELECT status FROM gpt_jobs WHERE id=$1 AND status IN ('VALIDATING','REVIEW_READY') FOR UPDATE", [row.job_id])).rows[0];
    if (draft?.status === "REVIEW_READY") return;
    if (draft?.status === "VALIDATING" && !retryable) throw new SeoWorkerError("CHECK_DELIVERY");
    const state = retryable ? Number(row.attempt_count) >= WORKER_DEFAULTS.maxAttempts ? "FAILED_FINAL" : "RETRY_WAIT" : code === "PRODUCT_DELETED" ? "CANCELLED" : "BLOCKED";
    await sql.query("UPDATE seo_worker_attempts SET ended_at=$3,result=$4 WHERE job_id=$1 AND lease_version=$2 AND ended_at IS NULL", [row.job_id, row.lease_version, this.now(), code]);
    await sql.query(`UPDATE seo_worker_jobs SET state=$2,lease_id=NULL,expires_at=NULL,last_error_code=$3,
      retry_at=$4,updated_at=$5,pipeline_active=($2!='CANCELLED') WHERE job_id=$1`,
    [row.job_id, state, code, state === "RETRY_WAIT" ? this.now() + getRetryDelay(Number(row.attempt_count), this.jitter()) : null, this.now()]);
    await this.projectStatus(sql, String(row.job_id), state === "CANCELLED" ? "CANCELLED" : state === "BLOCKED" ? "WAITING_INPUT" : "FAILED", collections);
    // A reclaimed attempt must never share a finalizer or keyword/submission checkpoint.
    await sql.query(`UPDATE gpt_jobs SET batch_id=NULL,payload=(payload::jsonb - 'finalizerToken' - 'finalizerUntil' - 'nextAttemptAt'
      || jsonb_build_object('checkpoints',COALESCE(payload::jsonb->'checkpoints','{}'::jsonb)-'submission'-'keywords'))::text WHERE id=$1`, [row.job_id]);
  }

  /** Completion is based on the existing durable Review delivery, not a client assertion. */
  private async settleReview(sql: WorkerSql, row: Record<string, unknown>): Promise<boolean> {
    if (!row.run_id) return false;
    // Review reads the finalized result directly from gpt_jobs. Older finalizers
    // persisted that result but left its delivery receipt pending forever.
    // Repair only matching, durable drafts; status alone is not proof of delivery.
    await sql.query(`UPDATE gpt_deliveries d SET delivered=1 FROM gpt_jobs j
      WHERE d.job_id=j.id AND j.id=$1 AND j.status='REVIEW_READY' AND d.delivered=0
      AND jsonb_typeof(j.payload::jsonb->'result'->'output')='object'
      AND j.payload::jsonb->'result'=d.payload::jsonb`, [row.job_id]);
    const delivered = (await sql.query(`SELECT j.id,s.status AS sync_status,r.payload::jsonb->>'reviewDecision' AS decision
      FROM gpt_jobs j JOIN gpt_deliveries d ON d.job_id=j.id LEFT JOIN gpt_sync s ON s.job_id=j.id
      LEFT JOIN gpt_review_state r ON r.job_id=j.id
      WHERE j.id=$1 AND j.status='REVIEW_READY' AND d.delivered=1`, [row.job_id])).rows[0];
    if (!delivered) return false;
    const inserted = (await sql.query(`INSERT INTO seo_worker_successes(job_id,run_id,completed_at) VALUES ($1,$2,$3)
      ON CONFLICT(job_id) DO NOTHING RETURNING job_id`, [row.job_id, row.run_id, this.now()])).rows[0];
    if (inserted) {
      await sql.query(`UPDATE seo_worker_runs SET successful=successful+1,updated_at=$2,
        state=CASE WHEN successful+1=target THEN 'COMPLETED' ELSE state END,
        stop_reason=CASE WHEN successful+1=target THEN 'TARGET_REACHED' ELSE stop_reason END WHERE id=$1`, [row.run_id, this.now()]);
    }
    await sql.query("UPDATE seo_worker_attempts SET ended_at=$3,result='SUCCESS' WHERE job_id=$1 AND lease_version=$2 AND ended_at IS NULL", [row.job_id, row.lease_version, this.now()]);
    const closed = delivered.sync_status === "SYNCED" || delivered.decision === "rejected";
    await sql.query("UPDATE seo_worker_jobs SET state=$3,pipeline_active=$4,lease_id=NULL,expires_at=NULL,updated_at=$2 WHERE job_id=$1", [row.job_id, this.now(), closed ? "CLOSED" : "READY_FOR_REVIEW", !closed]);
    return true;
  }

  async reconcileReviews(): Promise<void> {
    await this.database.transaction(sql => this.reconcileInTransaction(sql));
  }

  private async reconcileInTransaction(sql: WorkerSql, storeId?: string): Promise<void> {
    const rows = storeId
      ? await sql.query("SELECT * FROM seo_worker_jobs WHERE lease_id IS NOT NULL AND store_id=$1 FOR UPDATE", [storeId])
      : await sql.query("SELECT * FROM seo_worker_jobs WHERE lease_id IS NOT NULL FOR UPDATE");
    for (const row of rows.rows) await this.settleReview(sql, row);
  }

  async release(token: string, lease: WorkerLease, input: { code: string; retryable: boolean; requestId: string; collectionIds?: readonly string[] },
    collections?: { readonly titles: readonly string[]; readonly rules: readonly string[] }): Promise<{ released: true }> {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(input.code)) throw new SeoWorkerError("INVALID_ERROR_CODE");
    return this.database.transaction(async sql => {
      const principal = await this.authenticate(sql, token);
      await this.session(sql, principal, lease.sessionId);
      return this.idempotent(sql, `${principal.tokenId}:release`, input.requestId, { lease, code: input.code, retryable: input.retryable,
        ...(input.collectionIds?.length ? { collectionIds: input.collectionIds } : {}) }, async () => {
        const row = await this.assertLease(sql, principal, lease);
        await this.endLease(sql, row, input.code, input.retryable, collections);
        return { released: true as const };
      });
    });
  }

  async retryTerminalJob(storeId: string, jobId: string): Promise<{ handled: boolean; retried: boolean }> {
    requireLabel(storeId);
    requireLabel(jobId);
    return this.database.transaction(async sql => {
      const row = (await sql.query(`SELECT w.*,j.status AS job_status FROM seo_worker_jobs w
        JOIN gpt_jobs j ON j.id=w.job_id WHERE w.store_id=$1 AND w.job_id=$2 FOR UPDATE OF w,j`, [storeId, jobId])).rows[0];
      if (!row) return { handled: false, retried: false };
      if (row.state === "READY" && row.job_status === "PENDING") return { handled: true, retried: false };
      if (!["BLOCKED", "FAILED_FINAL", "RETRY_WAIT"].includes(String(row.state))) return { handled: false, retried: false };
      if (row.lease_id !== null) throw new SeoWorkerError("LEASE_ALREADY_ACTIVE");

      // Preserve lease_version and attempt rows so stale workers remain fenced and
      // the operator can still audit why the previous attempt stopped.
      await sql.query(`UPDATE seo_worker_jobs SET state='READY',pipeline_active=true,
        attempt_count=0,repair_count=0,lease_id=NULL,worker_id=NULL,session_id=NULL,run_id=NULL,token_id=NULL,
        expires_at=NULL,last_progress_at=NULL,retry_at=NULL,last_error_code=NULL,updated_at=$3
        WHERE store_id=$1 AND job_id=$2`, [storeId, jobId, this.now()]);
      await sql.query(`UPDATE gpt_jobs SET status='PENDING',batch_id=NULL,payload=(
        payload::jsonb - 'error' - 'result' - 'finalizerToken' - 'finalizerUntil' - 'nextAttemptAt' - 'classificationCollectionTitles' - 'classificationCollectionRules'
        || jsonb_build_object(
          'status','PENDING',
          'updatedAt',$3::bigint,
          'checkpoints',COALESCE(payload::jsonb->'checkpoints','{}'::jsonb)-'keywords'-'submission'
        ))::text WHERE store_id=$1 AND id=$2`, [storeId, jobId, this.now()]);
      return { handled: true, retried: true };
    });
  }

  async revoke(storeId: string, tokenId: string): Promise<void> {
    await this.database.transaction(async sql => {
      const token = (await sql.query("UPDATE seo_worker_tokens SET revoked_at=$3 WHERE id=$1 AND (all_stores OR store_id=$2 OR store_ids @> jsonb_build_array($2::text)) RETURNING id", [tokenId, storeId, this.now()])).rows[0];
      if (!token) throw new SeoWorkerError("TOKEN_NOT_FOUND");
      for (const row of (await sql.query("SELECT * FROM seo_worker_jobs WHERE token_id=$1 AND lease_id IS NOT NULL FOR UPDATE", [tokenId])).rows) await this.endLease(sql, row, "TOKEN_REVOKED", true);
      await sql.query("UPDATE seo_worker_runs SET state='PARTIAL',stop_reason='TOKEN_REVOKED',updated_at=$2 WHERE state='RUNNING' AND session_id IN (SELECT id FROM seo_worker_sessions WHERE token_id=$1)", [tokenId, this.now()]);
      await sql.query("UPDATE seo_worker_sessions SET active=false WHERE token_id=$1", [tokenId]);
    });
  }

  async deleteRevokedToken(storeId: string, tokenId: string): Promise<void> {
    await this.database.transaction(async sql => {
      const token = (await sql.query(`UPDATE seo_worker_tokens SET deleted_at=$3
        WHERE id=$1 AND deleted_at IS NULL AND revoked_at IS NOT NULL
        AND (all_stores OR store_id=$2 OR store_ids @> jsonb_build_array($2::text)) RETURNING id`, [tokenId, storeId, this.now()])).rows[0];
      if (!token) throw new SeoWorkerError("REVOKED_TOKEN_NOT_FOUND");
    });
  }

  private async recoverInTransaction(sql: WorkerSql): Promise<number> {
    await this.reconcileInTransaction(sql);
    const rows = (await sql.query(`SELECT w.* FROM seo_worker_jobs w JOIN seo_worker_tokens t ON t.id=w.token_id
      WHERE w.lease_id IS NOT NULL AND (w.expires_at<=$1 OR w.last_progress_at<=$2 OR (NOT t.is_permanent AND t.expires_at<=$1) OR t.revoked_at IS NOT NULL)
      FOR UPDATE OF w`, [this.now(), this.now() - WORKER_DEFAULTS.idleMs])).rows;
    for (const row of rows) await this.endLease(sql, row, "LEASE_EXPIRED", true);
    const ready = (await sql.query("UPDATE seo_worker_jobs SET state='READY',retry_at=NULL,updated_at=$1 WHERE state='RETRY_WAIT' AND retry_at<=$1 RETURNING job_id", [this.now()])).rows;
    for (const row of ready) await this.projectStatus(sql, String(row.job_id), "PENDING");
    return rows.length;
  }

  async recover(): Promise<number> { return this.database.transaction(sql => this.recoverInTransaction(sql)); }
}
