import type { AmazonCrawlerJobController, CrawlerMonitorQuery, CrawlerMonitorResponse } from "../types";

type Visibility = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

/** Schedule the next read after completion. Hiding a tab never aborts a job or its in-flight read. */
export function startVisiblePolling(read: (signal: AbortSignal) => Promise<number>,
  visibility: Visibility | undefined = typeof document === "undefined" ? undefined : document,
): (() => void) & { refresh: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let requested = false;
  let failureDelay = 3_000;
  async function tick(): Promise<void> {
    if (controller.signal.aborted || visibility?.hidden || busy) return;
    requested = false;
    busy = true;
    let delay: number;
    try {
      delay = await read(controller.signal);
      failureDelay = 3_000;
    } catch {
      failureDelay = Math.min(failureDelay * 2, 30_000);
      delay = failureDelay;
    } finally { busy = false; }
    if (controller.signal.aborted || visibility?.hidden) return;
    if (requested) void tick();
    else timer = setTimeout(() => void tick(), delay);
  }
  function refresh(): void {
    clearTimeout(timer);
    requested = true;
    void tick();
  }
  visibility?.addEventListener("visibilitychange", refresh);
  void tick();
  return Object.assign(() => {
    controller.abort();
    clearTimeout(timer);
    visibility?.removeEventListener("visibilitychange", refresh);
  }, { refresh });
}

type MonitorListener = (value: CrawlerMonitorResponse | null, error?: unknown) => void;
interface Subscription {
  latest: CrawlerMonitorResponse | null;
  listeners: Set<MonitorListener>;
  polling: ReturnType<typeof startVisiblePolling>;
  generation: number;
}
const subscriptions = new WeakMap<AmazonCrawlerJobController, Map<string, Subscription>>();

/** The initiating run and its mounted page share a single read, including on route changes. */
export function watchCrawlerMonitor(controller: AmazonCrawlerJobController, query: CrawlerMonitorQuery,
  listener: MonitorListener): () => void {
  let group = subscriptions.get(controller);
  if (!group) { group = new Map(); subscriptions.set(controller, group); }
  const key = JSON.stringify([query.storeId, query.platform, query.jobId ?? null]);
  let entry = group.get(key);
  if (!entry) {
    const listeners = new Set<MonitorListener>();
    const polling = startVisiblePolling(async signal => {
      const current = group.get(key);
      const generation = current?.generation ?? 0;
      const last = current?.latest;
      const previous = last?.jobs.find(job => job.jobId === last.trackedJobId);
      try {
        const known = previous?.seoQueueHandoff?.pending ? undefined : previous?.resultRevision;
        const response = await controller.monitor({ ...query, known, signal });
        const subscription = group.get(key);
        if (signal.aborted || !subscription || generation !== subscription.generation) return 0;
        const jobs = response.unchangedJobId && previous?.jobId === response.unchangedJobId
          ? [previous, ...response.jobs] : response.jobs;
        const next = { ...response, jobs };
        subscription.latest = next;
        for (const notify of listeners) notify(next);
        const tracked = jobs.find(job => job.jobId === response.trackedJobId);
        if (response.activeJobId) return 3_000;
        return tracked?.seoQueueHandoff?.pending ? 6_000 : 20_000;
      } catch (error) {
        if (signal.aborted || generation !== group.get(key)?.generation) return 0;
        for (const notify of listeners) notify(null, error);
        throw error;
      }
    });
    entry = { latest: null, listeners, polling, generation: 0 };
    group.set(key, entry);
  }
  entry.listeners.add(listener);
  if (entry.latest) listener(entry.latest);
  return () => {
    entry.listeners.delete(listener);
    if (!entry.listeners.size) { entry.polling(); group.delete(key); }
  };
}

export function refreshCrawlerMonitor(controller: AmazonCrawlerJobController): void {
  for (const entry of subscriptions.get(controller)?.values() ?? []) {
    entry.generation++;
    entry.latest = null;
    entry.polling.refresh();
  }
}
