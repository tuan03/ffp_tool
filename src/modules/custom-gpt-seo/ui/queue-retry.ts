import type { GptQueuePage } from "../service";

/** Only call after the retry mutation is acknowledged; background reads reconcile worker claims. */
export function applyConfirmedQueueRetry(queue: GptQueuePage, jobId: string): GptQueuePage {
  const job = queue.jobs.find(candidate => candidate.id === jobId);
  if (!job || !["FAILED", "WAITING_INPUT", "NEEDS_CHANGES"].includes(job.status)) return queue;
  return {
    ...queue,
    jobs: queue.jobs.map(candidate => candidate.id === jobId
      ? { ...candidate, status: "PENDING", error: undefined } : candidate),
    counts: {
      ...queue.counts,
      [job.status]: Math.max(0, (queue.counts[job.status] ?? 0) - 1),
      PENDING: (queue.counts.PENDING ?? 0) + 1,
    },
  };
}

/** Only call after a delete/clear mutation is acknowledged; background reads reconcile pagination. */
export function applyConfirmedQueueRemoval(queue: GptQueuePage, jobIds: readonly string[]): GptQueuePage {
  if (jobIds.length === 0) return queue;
  const removedIds = new Set(jobIds);
  const removedJobs = queue.jobs.filter(candidate => removedIds.has(candidate.id));
  if (removedJobs.length === 0) return queue;
  const nextCounts: Record<string, number> = { ...queue.counts };
  for (const job of removedJobs) {
    if (nextCounts[job.status] !== undefined) {
      nextCounts[job.status] = Math.max(0, nextCounts[job.status] - 1);
    }
  }
  return {
    ...queue,
    jobs: queue.jobs.filter(candidate => !removedIds.has(candidate.id)),
    counts: nextCounts,
    ...(queue.filteredCount === undefined ? {} : { filteredCount: Math.max(0, queue.filteredCount - removedJobs.length) }),
  };
}
