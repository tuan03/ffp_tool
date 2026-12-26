import { finalizeExternalSeo, runSeoContentDetailed, registerSeoContentKeywords, SeoCorpusCommitCoordinator, FileSeoConflictCorpus } from "../../src/modules/seo-content";
import type { SeoContentDetailedResult } from "../../src/modules/seo-content";
import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";
import { applyProfileTemplate, buildProfileSeoInput, readFinalizationProfile, summarizeProfileSpecText } from "../product-profiles/seo-input";
import type { SeoQueue } from "./queue-contract";

export type InlineFinalizationOutcome =
  | { readonly status: "REVIEW_READY" }
  | { readonly status: "NEEDS_CHANGES"; readonly error: string }
  | { readonly status: "VALIDATING" };

async function executeClaimedFinalization(
  queue: SeoQueue,
  job: GptSeoJob,
  finalize = finalizeExternalSeo,
): Promise<InlineFinalizationOutcome> {
  try {
    const profile = job.execution.source === "auto_seo" ? undefined : readFinalizationProfile({
      storeId: job.storeId, research: job.checkpoints.research, submission: job.checkpoints.submission,
    });
    const input = profile ? buildProfileSeoInput(job.input, profile) : job.input;
    let result: SeoContentDetailedResult;
    if (job.settings.provider === "gemini") {
      const prepared = await new SeoCorpusCommitCoordinator().prepare({
        corpusKey: new FileSeoConflictCorpus({ storeId: job.storeId }).getFilePath(),
        runSeo: () => runSeoContentDetailed(input, { imageMode: "alt_only", execution: job.execution }),
        register: execution => registerSeoContentKeywords(input, execution, { execution: job.execution }),
      });
      result = prepared.execution;
    } else {
      const externalResult = await finalize(
        input,
        job.checkpoints.analysis,
        job.checkpoints.keywords,
        job.checkpoints.submission,
        {
          execution: job.execution,
          ...(profile ? {
            resolvedProductType: profile.shopifyProductType,
            profileSpecifications: [
              profile.shopifyProductType,
              summarizeProfileSpecText(profile),
              ...new Set(profile.variants.flatMap(variant => Object.values(variant.options))),
            ].join(" "),
          } : {}),
        },
      );
      result = {
        ...externalResult,
        metadata: { ...externalResult.metadata, engine: job.settings.provider },
      };
    }
    const original = job.execution.originalSnapshot && typeof job.execution.originalSnapshot === "object"
      ? job.execution.originalSnapshot as Record<string, unknown>
      : {};
    result = {
      ...result,
      output: {
        ...result.output,
        productDescription: profile
          ? applyProfileTemplate(result.output.productDescription, profile.descriptionTemplate)
          : result.output.productDescription,
        productHandle: typeof original.handle === "string" ? original.handle : "",
      },
    };
    await queue.finish(job.storeId, job.id, result, job.finalizerToken);
    return { status: "REVIEW_READY" };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Finalization failed";
    const name = error instanceof Error ? error.name : "";
    if (/RevisionConflict|LockTimeout/.test(name) || /SEO_QUEUE_STORAGE_UNAVAILABLE|SQLITE_BUSY|EBUSY|EMFILE/.test(message)) {
      await queue.retryFinalization(job.storeId, job.id, "Temporary storage contention; automatic retry scheduled", job.finalizerToken);
      return { status: "VALIDATING" };
    }
    await queue.failValidation(job.storeId, job.id, message, job.finalizerToken);
    return { status: "NEEDS_CHANGES", error: message };
  }
}

export async function processCustomGptJob(queue: SeoQueue, finalize = finalizeExternalSeo): Promise<void> {
  for (const job of await queue.pendingFinalization()) {
    await executeClaimedFinalization(queue, job, finalize);
  }
}

export async function finalizeSingleJobInline(
  queue: SeoQueue,
  storeId: string,
  jobId: string,
  finalize = finalizeExternalSeo,
): Promise<InlineFinalizationOutcome> {
  if (queue.claimInlineFinalization) {
    const claimed = await queue.claimInlineFinalization(storeId, jobId, 15_000);
    if (claimed) {
      return executeClaimedFinalization(queue, claimed, finalize);
    }
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const current = await queue.get(storeId, jobId);
    if (current.status === "REVIEW_READY") return { status: "REVIEW_READY" };
    if (current.status === "NEEDS_CHANGES") return { status: "NEEDS_CHANGES", error: current.error ?? "Validation failed" };
    if (current.status !== "VALIDATING") break;
    await new Promise<void>(resolve => { setTimeout(resolve, 150); });
  }
  return { status: "VALIDATING" };
}
