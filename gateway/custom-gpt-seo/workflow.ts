import {
  checkExternalSeoKeywords,
  hasBlockingSeoKeywordConflict,
  researchExternalSeo,
  validateExternalSeoAnalysis,
} from "../../src/modules/seo-content";
import type { ExternalSeoProvider, GptSeoJob } from "../../src/modules/custom-gpt-seo";

import { downloadProductImage } from "./images";
import { assertV2WorkerJob, SEO_WORKER_SCHEMA_VERSION } from "./input-contract";
import type { SeoQueue } from "./queue-contract";

export interface ExternalSeoWorkflowOptions {
  readonly queue: SeoQueue;
  readonly research?: typeof researchExternalSeo;
  readonly checkKeywords?: typeof checkExternalSeoKeywords;
  readonly downloadImage?: typeof downloadProductImage;
}

interface LeaseInput {
  readonly batchId: string;
  readonly leaseToken: string;
}

interface JobLeaseInput extends LeaseInput {
  readonly jobId: string;
}

interface MutationInput extends JobLeaseInput {
  readonly requestId: string;
}

function imageId(job: GptSeoJob, index: number): string {
  return job.input.images[index]?.id || `image-${index + 1}`;
}

function assertProvider(job: GptSeoJob, provider: ExternalSeoProvider): void {
  if (job.settings.provider !== provider) throw new Error("Job not found");
}

async function assertBatchProvider(
  queue: SeoQueue,
  storeId: string,
  batchId: string,
  provider: ExternalSeoProvider,
): Promise<void> {
  if ((await queue.batch(storeId, batchId)).provider !== provider) throw new Error("Batch not found");
}

function publicJob(job: GptSeoJob) {
  assertV2WorkerJob(job);
  return {
    jobId: job.id,
    status: job.status,
    input: { images: job.input.images.map(image => ({ id: image.id })), niche: job.input.niche, storeProfile: job.input.storeProfile },
    checkpoints: job.checkpoints,
    imageIds: job.input.images.map((_, index) => imageId(job, index)),
    schemaVersion: SEO_WORKER_SCHEMA_VERSION,
  };
}

export function createExternalSeoWorkflow(options: ExternalSeoWorkflowOptions) {
  const { queue } = options;
  const getProviderJob = async (storeId: string, provider: ExternalSeoProvider, jobId: string): Promise<GptSeoJob> => {
    const job = (await queue.get(storeId, jobId));
    assertProvider(job, provider);
    return job;
  };

  return {
    async getWork(storeId: string, provider: ExternalSeoProvider, ownerId: string) {
      const activeBatch = (await queue.activeBatch(storeId, ownerId));
      return {
        settings: (await queue.settings(storeId)),
        counts: (await queue.counts(storeId, provider)),
        activeBatch,
        blockedBy: null,
      };
    },

    async claim(storeId: string, provider: ExternalSeoProvider, ownerId: string, requestId: string) {
      return (await queue.claim(storeId, requestId, provider, ownerId));
    },

    async getBatch(storeId: string, provider: ExternalSeoProvider, batchId: string) {
      (await assertBatchProvider(queue, storeId, batchId, provider));
      return (await queue.batch(storeId, batchId));
    },

    async getJob(storeId: string, provider: ExternalSeoProvider, jobId: string) {
      return publicJob((await getProviderJob(storeId, provider, jobId)));
    },

    async listImageReferences(storeId: string, provider: ExternalSeoProvider, jobId: string, offset: number) {
      const job = (await getProviderJob(storeId, provider, jobId));
      return {
        jobId,
        images: job.input.images.slice(offset, offset + 5).map((_, localIndex) => ({
          id: imageId(job, offset + localIndex),
        })),
        nextOffset: offset + 5 < job.input.images.length ? offset + 5 : null,
      };
    },

    async getImage(storeId: string, provider: ExternalSeoProvider, jobId: string, requestedImageId: string) {
      const job = (await getProviderJob(storeId, provider, jobId));
      const index = job.input.images.findIndex((_, imageIndex) => imageId(job, imageIndex) === requestedImageId);
      if (index < 0) throw new Error("Image not found");
      return (options.downloadImage ?? downloadProductImage)(job.input.images[index]!.url);
    },

    async renew(storeId: string, provider: ExternalSeoProvider, input: LeaseInput) {
      (await assertBatchProvider(queue, storeId, input.batchId, provider));
      return (await queue.renew(storeId, input.batchId, input.leaseToken));
    },

    async release(storeId: string, provider: ExternalSeoProvider, input: LeaseInput) {
      (await assertBatchProvider(queue, storeId, input.batchId, provider));
      (await queue.release(storeId, input.batchId, input.leaseToken));
      return { released: true };
    },

    async saveAnalysis(storeId: string, provider: ExternalSeoProvider, input: MutationInput & { readonly analysis: unknown }) {
      const job = (await getProviderJob(storeId, provider, input.jobId));
      assertV2WorkerJob(job);
      const validated = validateExternalSeoAnalysis(job.input, input.analysis);
      const candidate = input.analysis && typeof input.analysis === "object" && !Array.isArray(input.analysis)
        ? input.analysis as Record<string, unknown>
        : {};
      if (candidate.reviewRequired !== false || typeof candidate.confidence !== "number"
        || candidate.confidence < 0.6 || candidate.confidence > 1
        || !Array.isArray(candidate.identityCandidates) || !Array.isArray(candidate.excludedSceneEntities)
        || !validated.understanding.physicalProductIdentity.trim()
        || validated.understanding.physicalProductIdentity.trim().toLowerCase() === "unknown") {
        throw new Error("PRODUCT_IDENTITY_AMBIGUOUS");
      }
      return (await queue.checkpoint(storeId, input.jobId, {
        ...input,
        stage: "analysis",
        payload: input.analysis,
        requestPayload: { operation: "analysis", input },
      }));
    },

    async research(storeId: string, provider: ExternalSeoProvider, input: MutationInput & { readonly seeds: readonly string[] }) {
      const job = (await getProviderJob(storeId, provider, input.jobId));
      (await queue.assertLease(storeId, input.batchId, input.leaseToken, input.jobId));
      if (!job.checkpoints.analysis) throw new Error("Save analysis first");
      if (!input.seeds.length || input.seeds.length > 5 || input.seeds.some(seed => !seed.trim() || seed.length > 120)) throw new Error("Invalid seeds");
      const requestPayload = { operation: "research", input };
      const replay = (await queue.replayMutation(input.jobId, input.requestId, requestPayload));
      if (replay) return replay.payload;
      const suggestions = await (options.research ?? researchExternalSeo)([...input.seeds], job.settings.language);
      const payload = { suggestions, source: "google_suggest" };
      (await queue.checkpoint(storeId, input.jobId, { ...input, stage: "research", payload, requestPayload }));
      return payload;
    },

    async chooseKeywords(storeId: string, provider: ExternalSeoProvider, input: MutationInput & { readonly keywords: readonly string[]; readonly reason: string }) {
      const job = (await getProviderJob(storeId, provider, input.jobId));
      (await queue.assertLease(storeId, input.batchId, input.leaseToken, input.jobId));
      if (!job.checkpoints.research) throw new Error("Complete research first");
      if (!input.keywords.length || input.keywords.length > 10 || input.keywords.some(keyword => !keyword.trim() || keyword.length > 120)) throw new Error("Invalid keywords");
      if (!input.reason.trim()) throw new Error("Invalid reason");
      const requestPayload = { operation: "keywords", input };
      const replay = (await queue.replayMutation(input.jobId, input.requestId, requestPayload));
      if (replay) {
        const replayPayload = replay.payload && typeof replay.payload === "object" && !Array.isArray(replay.payload)
          ? replay.payload as Record<string, unknown>
          : {};
        return { saved: !Object.hasOwn(replayPayload, "saved") || replayPayload.saved === true, ...replayPayload };
      }
      const check = await (options.checkKeywords ?? checkExternalSeoKeywords)([...input.keywords], { execution: job.execution, input: job.input, analysis: job.checkpoints.analysis });
      if (hasBlockingSeoKeywordConflict(check)) {
        const payload = { saved: false, check };
        (await queue.rememberMutation(input.jobId, input.requestId, requestPayload, payload));
        return payload;
      }
      const payload = { keywords: [...input.keywords], reason: input.reason, check };
      (await queue.checkpoint(storeId, input.jobId, { ...input, stage: "keywords", payload, requestPayload }));
      return { saved: true, ...payload };
    },

    async checkKeywordConflicts(storeId: string, provider: ExternalSeoProvider, input: JobLeaseInput & { readonly keywords: readonly string[] }) {
      const job = (await getProviderJob(storeId, provider, input.jobId));
      (await queue.assertLease(storeId, input.batchId, input.leaseToken, input.jobId));
      if (!job.checkpoints.research) throw new Error("Complete research first");
      if (!input.keywords.length || input.keywords.length > 10 || input.keywords.some(keyword => !keyword.trim() || keyword.length > 120)) throw new Error("Invalid keywords");
      return (options.checkKeywords ?? checkExternalSeoKeywords)([...input.keywords], { execution: job.execution, input: job.input, analysis: job.checkpoints.analysis });
    },

    async submit(storeId: string, provider: ExternalSeoProvider, input: MutationInput & { readonly submission: unknown }) {
      const job = (await getProviderJob(storeId, provider, input.jobId));
      if (!job.checkpoints.analysis || !job.checkpoints.research || !job.checkpoints.keywords) throw new Error("Complete analysis, research and keywords first");
      (await queue.checkpoint(storeId, input.jobId, {
        ...input,
        stage: "submission",
        payload: input.submission,
        requestPayload: { operation: "submission", input },
      }));
      return { jobId: input.jobId, status: "VALIDATING" as const };
    },

    async getResult(storeId: string, provider: ExternalSeoProvider, jobId: string) {
      const job = (await getProviderJob(storeId, provider, jobId));
      return { jobId, status: job.status, result: job.result, error: job.error };
    },

    async reportIssue(storeId: string, provider: ExternalSeoProvider, input: JobLeaseInput & { readonly message: string }) {
      (await getProviderJob(storeId, provider, input.jobId));
      (await queue.issue(storeId, input.jobId, input.batchId, input.leaseToken, input.message));
      return { status: "WAITING_INPUT" as const };
    },

    async listWaiting(storeId: string, provider: ExternalSeoProvider, offset: number) {
      const jobs = (await queue.list(storeId, "WAITING_INPUT", offset, provider));
      return {
        jobs: jobs.map(job => ({
          jobId: job.id,
          status: job.status,
          imageCount: job.input.images.length,
          issue: job.error,
        })),
        nextOffset: jobs.length === 50 ? offset + 50 : null,
      };
    },
  };
}

export type ExternalSeoWorkflow = ReturnType<typeof createExternalSeoWorkflow>;
