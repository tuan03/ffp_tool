import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";

import { AppIcon } from "../../../shared/components/AppIcon";
import { useDialogFocus } from "../../../shared/hooks/useDialogFocus";
import { persistBrowserActiveStoreId, readActiveStoreId } from "../../../shared/active-store";
import { resolveSeoQueueStoreId } from "../../../shared/seo-queue-navigation";

import type { CustomGptClient, GptQueuePage, SeoQueueStore } from "../service";
import type { CliAssignment } from "../cli-queue";
import type { GptSeoJob, GptSeoSettings } from "../types";

import { StoreSelector } from "./StoreSelector";
import { CliQueuePanel } from "./components/CliQueuePanel";
import type { CliTarget } from "./components/CliQueuePanel";
import { AgentAccessPanel } from "./AgentAccessPanel";
import {
  buildQueueSummaries,
  canDeleteQueueJob,
  canProcessCliJob,
  canRetryJob,
  filterQueueJobs,
  getBatchOwnerLabel,
  getJobSourceTitle,
  getProviderPresentation,
  getStatusesForGroup,
} from "./seo-queue-view-model";
import type { QueueProviderFilter, QueueStatusGroup } from "./seo-queue-view-model";
import { QUEUE_FIELD_CLASS_NAME as FIELD_CLASS_NAME, QUEUE_PRIMARY_BUTTON_CLASS_NAME as PRIMARY_BUTTON_CLASS_NAME, QUEUE_SECONDARY_BUTTON_CLASS_NAME as SECONDARY_BUTTON_CLASS_NAME } from "./queue-styles";
import { QueueJobDetail } from "./components/QueueJobDetail";
import { QueueJobsTable } from "./components/QueueJobsTable";
import { applyConfirmedQueueRemoval, applyConfirmedQueueRetry } from "./queue-retry";
import { useQueueBulkRetry } from "./useQueueBulkRetry";
import { QueueBulkRetryControls } from "./components/QueueBulkRetryControls";

interface Notice {
  readonly kind: "success" | "error";
  readonly text: string;
}

interface SelectedQueueRow {
  readonly cliTarget: CliTarget | null;
  readonly canRetry: boolean;
}

const STATUS_GROUP_LABELS: Record<Exclude<QueueStatusGroup, "all">, string> = {
  waiting: "Chờ xử lý",
  processing: "Đang xử lý",
  attention: "Cần xử lý",
  ready: "Sẵn sàng duyệt",
  cancelled: "Đã hủy",
};

function buildSelectedQueueRow(job: GptSeoJob): SelectedQueueRow {
  return {
    cliTarget: canProcessCliJob(job) ? { id: job.id, mode: canRetryJob(job) ? "attention" : "waiting" } : null,
    canRetry: canRetryJob(job),
  };
}

function formatClearSummary(result: { readonly cleared: number; readonly archived: number; readonly preservedActive: number; readonly preservedFailed: number }, excludedAssignedCount: number): string {
  const parts: string[] = [];
  if (result.cleared > 0) parts.push(`Đã xóa hẳn ${result.cleared} sản phẩm`);
  if (result.archived > 0) parts.push(`lưu trữ ${result.archived} sản phẩm đã đồng bộ Shopify`);
  if (parts.length === 0) parts.push("Không có sản phẩm nào được xóa");
  const kept: string[] = [];
  if (result.preservedActive > 0) kept.push(`${result.preservedActive} đang xử lý/đồng bộ`);
  if (result.preservedFailed > 0) kept.push(`${result.preservedFailed} lỗi đồng bộ Shopify`);
  if (excludedAssignedCount > 0) kept.push(`${excludedAssignedCount} đang giao cho lô CLI`);
  return kept.length > 0 ? `${parts.join(", ")}. Giữ lại ${kept.join(", ")}.` : `${parts.join(", ")}.`;
}

const TRANSFERABLE_STATUSES = ["PENDING", "WAITING_INPUT", "NEEDS_CHANGES", "FAILED"] as const;

export function CustomGptSeoPage({ client }: { readonly client: CustomGptClient }): React.JSX.Element {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialStoreId = useRef(resolveSeoQueueStoreId(
    searchParams,
    typeof window === "undefined" ? undefined : readActiveStoreId(window.localStorage),
  )).current;
  const [storeId, setStoreId] = useState(initialStoreId);
  const [stores, setStores] = useState<readonly SeoQueueStore[]>([{ storeId: initialStoreId, shopDomain: "" }]);
  const [isStoreListLoading, setIsStoreListLoading] = useState(true);
  const [settings, setSettings] = useState<GptSeoSettings | null>(null);
  const [queue, setQueue] = useState<GptQueuePage | null>(null);
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [isBusy, setIsBusy] = useState(false);
  const [selectedRows, setSelectedRows] = useState<ReadonlyMap<string, SelectedQueueRow>>(new Map());
  const [assignments, setAssignments] = useState<ReadonlyMap<string, CliAssignment>>(new Map());
  const [cliRefreshToken, setCliRefreshToken] = useState(0);
  const handleAssignments = useCallback((next: ReadonlyMap<string, CliAssignment>) => {
    setAssignments(next);
    setSelectedRows(previous => {
      if (![...previous.keys()].some(id => next.has(id))) return previous;
      return new Map([...previous].filter(([id]) => !next.has(id)));
    });
  }, []);
  const [retryingKeys, setRetryingKeys] = useState<ReadonlySet<string>>(new Set());
  const pendingRetries = useRef(new Set<string>());
  const [deletingKeys, setDeletingKeys] = useState<ReadonlySet<string>>(new Set());
  const pendingDeletes = useRef(new Set<string>());
  const storeGeneration = useRef(0);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [selectedJob, setSelectedJob] = useState<GptSeoJob | null>(null);
  const [query, setQuery] = useState("");
  const [statusGroup, setStatusGroup] = useState<QueueStatusGroup>("all");
  const [providerFilter, setProviderFilter] = useState<QueueProviderFilter>("all");
  const refreshGeneration = useRef(0);
  const viewingStore = useRef(storeId);
  viewingStore.current = storeId;
  const refreshController = useRef<AbortController | null>(null);
  const [isAgentPanelOpen, setIsAgentPanelOpen] = useState(false);
  const [hasOpenedAgentPanel, setHasOpenedAgentPanel] = useState(false);
  const [hasQueueLoadError, setHasQueueLoadError] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null);
  const jobDialogRef = useDialogFocus({ isOpen: selectedJobId !== null, onClose: () => setSelectedJobId(null) });

  useEffect(() => {
    let isCurrent = true;
    void client.settings(storeId).then(next => { if (isCurrent) setSettings(next); }).catch(error => {
      if (isCurrent) setNotice({ kind: "error", text: error instanceof Error ? error.message : "Không tải được cấu hình SEO." });
    });
    return () => { isCurrent = false; };
  }, [client, storeId]);

  useEffect(() => {
    let cancelled = false;
    void client.stores()
      .then(configuredStores => {
        if (cancelled) return;
        if (configuredStores.length === 0) throw new Error("Chưa có cửa hàng nào được cấu hình.");
        setStores(configuredStores.some(store => store.storeId === initialStoreId)
          ? configuredStores
          : [{ storeId: initialStoreId, shopDomain: "" }, ...configuredStores]);
      })
      .catch(error => {
        if (!cancelled) setNotice({ kind: "error", text: error instanceof Error ? error.message : "Không tải được danh sách cửa hàng." });
      })
      .finally(() => {
        if (!cancelled) setIsStoreListLoading(false);
      });
    return () => { cancelled = true; };
  }, [client]);

  const refresh = useCallback(async (isBackground = false): Promise<void> => {
    const generation = ++refreshGeneration.current;
    refreshController.current?.abort();
    const controller = new AbortController();
    refreshController.current = controller;
    try {
      const nextQueue = await client.list(storeId, offset, {
        signal: controller.signal,
        statuses: getStatusesForGroup(statusGroup),
        ...(providerFilter === "all" ? {} : { provider: providerFilter }),
      });
      if (generation !== refreshGeneration.current) return;
      setQueue(nextQueue);
      setSelectedRows(previous => {
        const next = new Map(previous);
        let changed = false;
        for (const job of nextQueue.jobs) {
          if (!next.has(job.id)) continue;
          if (!canDeleteQueueJob(job)) {
            next.delete(job.id);
            changed = true;
            continue;
          }
          const updated = buildSelectedQueueRow(job);
          const current = next.get(job.id);
          if (
            current?.canRetry !== updated.canRetry ||
            current?.cliTarget?.id !== updated.cliTarget?.id ||
            current?.cliTarget?.mode !== updated.cliTarget?.mode
          ) {
            next.set(job.id, updated);
            changed = true;
          }
        }
        return changed ? next : previous;
      });
      setHasQueueLoadError(false);
      setLastRefreshedAt(new Date().toLocaleTimeString("vi-VN"));
    } catch (error) {
      if (!isBackground && generation === refreshGeneration.current && !controller.signal.aborted) setHasQueueLoadError(true);
      throw error;
    }
  }, [client, offset, providerFilter, statusGroup, storeId]);
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;
  const bulkRetry = useQueueBulkRetry({ client, storeId,
    ...(providerFilter === "all" ? {} : { provider: providerFilter }),
    onConfirmed: outcomes => {
      refreshGeneration.current += 1;
      refreshController.current?.abort();
      setQueue(previous => previous ? outcomes.reduce((page, outcome) => outcome.status === "retried" ? applyConfirmedQueueRetry(page, outcome.jobId) : page, previous) : previous);
      setSelectedJob(previous => previous && outcomes.some(outcome => outcome.jobId === previous.id && outcome.status === "retried") ? { ...previous, status: "PENDING", error: undefined } : previous);
      setSelectedRows(previous => new Map([...previous].filter(([id]) => !outcomes.some(outcome => outcome.jobId === id && outcome.status !== "failed"))));
    },
    onFinish: () => {
      const generation = storeGeneration.current;
      const backgroundRefresh = latestRefresh.current(true);
      const readGeneration = refreshGeneration.current;
      void backgroundRefresh.catch(error => {
        if (storeGeneration.current === generation && refreshGeneration.current === readGeneration && !(error instanceof Error && error.name === "AbortError")) setNotice({ kind: "error", text: "Chưa tải lại được danh sách. Kết quả thử lại đã xác nhận được giữ nguyên; bấm Làm mới để đối chiếu." });
      });
    },
  });
  const isInteractionBusy = isBusy || bulkRetry.isRunning;
  useEffect(() => { setSelectedRows(new Map()); }, [storeId, providerFilter, statusGroup, query]);
  useEffect(() => () => { storeGeneration.current += 1; }, []);

  useEffect(() => {
    let cancelled = false;
    setIsBusy(true);
    setHasQueueLoadError(false);
    setNotice(null);
    void refresh()
      .catch(error => {
        if (!cancelled && !(error instanceof Error && error.name === "AbortError")) {
          setHasQueueLoadError(true);
          setNotice({ kind: "error", text: error instanceof Error ? error.message : "Không tải được hàng đợi." });
        }
      })
      .finally(() => {
        if (!cancelled) setIsBusy(false);
      });
    return () => { cancelled = true; refreshController.current?.abort(); };
  }, [refresh]);

  useEffect(() => {
    let cancelled = false;
    if (!selectedJobId) {
      setSelectedJob(null);
      return;
    }
    void client.job(storeId, selectedJobId)
      .then(job => { if (!cancelled) setSelectedJob(job); })
      .catch(error => {
        if (!cancelled) {
          setNotice({ kind: "error", text: error instanceof Error ? error.message : "Không tải được sản phẩm." });
          setSelectedJobId(null);
        }
      });
    return () => { cancelled = true; };
  }, [client, selectedJobId, storeId]);

  async function perform(operation: () => Promise<unknown>, successMessage: string): Promise<void> {
    setIsBusy(true);
    setNotice(null);
    try {
      await operation();
      if (viewingStore.current !== storeId) return;
      const settingsPromise = client.settings(storeId).then(nextSettings => {
        if (viewingStore.current === storeId) setSettings(nextSettings);
      });
      await Promise.all([refresh(), settingsPromise]);
      if (viewingStore.current !== storeId) return;
      if (selectedJobId) setSelectedJob(await client.job(storeId, selectedJobId));
      setNotice({ kind: "success", text: successMessage });
    } catch (error) {
      if (viewingStore.current === storeId) setNotice({ kind: "error", text: error instanceof Error ? error.message : "Thao tác thất bại." });
    } finally {
      if (viewingStore.current === storeId) setIsBusy(false);
    }
  }

  async function handleRetryJob(job: GptSeoJob): Promise<void> {
    if (bulkRetry.isRunning || assignments.has(job.id)) return;
    const key = `${storeId}:${job.id}`;
    if (pendingRetries.current.has(key)) return;
    const generation = storeGeneration.current;
    pendingRetries.current.add(key);
    setRetryingKeys(new Set(pendingRetries.current));
    setNotice(null);
    try {
      await client.retry(storeId, job.id);
      if (storeGeneration.current !== generation) return;
      // Fence reads that started before the confirmed mutation.
      refreshGeneration.current += 1;
      refreshController.current?.abort();
      setQueue(previous => previous ? applyConfirmedQueueRetry(previous, job.id) : previous);
      setSelectedJob(previous => previous?.id === job.id ? { ...previous, status: "PENDING", error: undefined } : previous);
      setNotice({ kind: "success", text: `Đã đưa “${getJobSourceTitle(job)}” vào hàng đợi xử lý lại.` });
      // A slow catalog must not delay confirmation or turn a successful retry into an error.
      const backgroundRefresh = latestRefresh.current(true);
      const readGeneration = refreshGeneration.current;
      void backgroundRefresh.catch(error => {
        if (storeGeneration.current === generation && refreshGeneration.current === readGeneration && !(error instanceof Error && error.name === "AbortError")) {
          setNotice({ kind: "success", text: "Đã đưa sản phẩm vào hàng đợi xử lý lại. Chưa tải lại được danh sách; bấm Làm mới để đối chiếu." });
        }
      });
    } catch (error) {
      if (storeGeneration.current === generation) setNotice({ kind: "error", text: error instanceof Error ? error.message : "Chưa xác nhận được yêu cầu thử lại. Làm mới để kiểm tra trạng thái." });
    } finally {
      pendingRetries.current.delete(key);
      setRetryingKeys(new Set(pendingRetries.current));
    }
  }

  function handleStoreChange(nextStoreId: string): void {
    if (!nextStoreId || nextStoreId === storeId) return;
    storeGeneration.current += 1;
    persistBrowserActiveStoreId(nextStoreId);
    setSearchParams({ storeId: nextStoreId }, { replace: true });
    refreshGeneration.current += 1;
    refreshController.current?.abort();
    setIsAgentPanelOpen(false);
    setHasOpenedAgentPanel(false);
    setHasQueueLoadError(false);
    setStoreId(nextStoreId);
    setSelectedRows(new Map());
    setAssignments(new Map());
    setOffset(0);
    setSettings(null);
    setQueue(null);
    setLastRefreshedAt(null);
    setSelectedJobId(null);
    setSelectedJob(null);
    setQuery("");
    setStatusGroup("all");
    setProviderFilter("all");
  }

  function handleProviderChange(provider: string): void {
    if (!settings) return;
    if (provider === "gemini" || provider === "custom_gpt" || provider === "codex_mcp") setSettings({ ...settings, provider });
  }

  function handleOpenJob(jobId: string): void {
    setSelectedJob(null);
    setSelectedJobId(jobId);
  }

  function handlePageChange(nextOffset: number): void {
    setOffset(nextOffset);
    document.getElementById("queue-list-title")?.scrollIntoView({ block: "start" });
  }

  async function handleDeleteJob(job: GptSeoJob): Promise<void> {
    if (bulkRetry.isRunning || assignments.has(job.id) || !canDeleteQueueJob(job)) return;
    const key = `${storeId}:${job.id}`;
    if (pendingDeletes.current.has(key) || pendingRetries.current.has(key)) return;
    const generation = storeGeneration.current;
    pendingDeletes.current.add(key);
    setDeletingKeys(new Set(pendingDeletes.current));
    setNotice(null);
    try {
      const result = await client.clearQueue(storeId, { jobIds: [job.id], cancelReadyReviews: true });
      if (storeGeneration.current !== generation) return;
      if (result.cleared > 0 || result.archived > 0) {
        refreshGeneration.current += 1;
        refreshController.current?.abort();
        setQueue(previous => previous ? applyConfirmedQueueRemoval(previous, [job.id]) : previous);
        setSelectedRows(previous => {
          if (!previous.has(job.id)) return previous;
          const next = new Map(previous);
          next.delete(job.id);
          return next;
        });
        if (selectedJobId === job.id) {
          setSelectedJobId(null);
          setSelectedJob(null);
        }
        setCliRefreshToken(token => token + 1);
        setNotice({
          kind: "success",
          text: result.cleared > 0
            ? `Đã xóa “${getJobSourceTitle(job)}” khỏi SEO Queue.`
            : `Đã gỡ “${getJobSourceTitle(job)}” khỏi SEO Queue (sản phẩm đã đồng bộ Shopify nên vẫn giữ lịch sử).`,
        });
        const backgroundRefresh = latestRefresh.current(true);
        const readGeneration = refreshGeneration.current;
        void backgroundRefresh.catch(error => {
          if (storeGeneration.current === generation && refreshGeneration.current === readGeneration && !(error instanceof Error && error.name === "AbortError")) {
            setNotice({ kind: "success", text: "Đã xóa sản phẩm khỏi hàng đợi. Bấm Làm mới để đối chiếu trang hiện tại." });
          }
        });
      } else if (result.preservedActive > 0) {
        setNotice({ kind: "error", text: "Sản phẩm đang được xử lý hoặc đồng bộ Shopify nên chưa thể xóa." });
      } else if (result.preservedFailed > 0) {
        setNotice({ kind: "error", text: "Sản phẩm đang có lỗi đồng bộ Shopify cần kiểm tra nên chưa thể xóa." });
      } else {
        setNotice({ kind: "success", text: "Sản phẩm đã không còn trong hàng đợi." });
        void latestRefresh.current(true).catch(() => undefined);
      }
    } catch (error) {
      if (storeGeneration.current === generation) setNotice({ kind: "error", text: error instanceof Error ? error.message : "Không xóa được sản phẩm khỏi Queue." });
    } finally {
      pendingDeletes.current.delete(key);
      setDeletingKeys(new Set(pendingDeletes.current));
    }
  }

  async function handleDeleteSelected(): Promise<void> {
    const jobIds = [...selectedRows.keys()].filter(id => !assignments.has(id));
    if (jobIds.length === 0) return;
    const confirmed = window.confirm(
      `Xóa hẳn ${jobIds.length} sản phẩm đã chọn khỏi SEO Queue?\n\nCác sản phẩm Chờ xử lý, Cần xử lý và Sẵn sàng duyệt (chưa đồng bộ Shopify) sẽ bị hủy hẳn khỏi cả SEO Queue và SEO Review. Sản phẩm đang xử lý hoặc đã/đang Sync Shopify sẽ được giữ lại an toàn.`,
    );
    if (!confirmed) return;
    setIsBusy(true);
    setNotice(null);
    try {
      const excludedIds = [...assignments.keys()];
      const result = await client.clearQueue(storeId, {
        jobIds,
        ...(excludedIds.length > 0 ? { excludeJobIds: excludedIds } : {}),
        cancelReadyReviews: true,
      });
      if (viewingStore.current !== storeId) return;
      const deletedSet = new Set(jobIds);
      setSelectedRows(new Map());
      if (selectedJobId && deletedSet.has(selectedJobId)) {
        setSelectedJobId(null);
        setSelectedJob(null);
      }
      setCliRefreshToken(token => token + 1);
      await refresh();
      setNotice({
        kind: "success",
        text: formatClearSummary(result, 0),
      });
    } catch (error) {
      if (viewingStore.current === storeId) setNotice({ kind: "error", text: error instanceof Error ? error.message : "Không xóa được các sản phẩm đã chọn." });
    } finally {
      if (viewingStore.current === storeId) setIsBusy(false);
    }
  }

  async function handleClearQueue(): Promise<void> {
    const isFiltered = statusGroup !== "all" || providerFilter !== "all";
    const filterParts: string[] = [];
    if (statusGroup !== "all") filterParts.push(`trạng thái "${STATUS_GROUP_LABELS[statusGroup]}"`);
    if (providerFilter !== "all") filterParts.push(`AI "${getProviderPresentation(providerFilter).label}"`);
    const scopeDescription = isFiltered
      ? `tất cả sản phẩm thuộc ${filterParts.join(" · ")} của store ${storeId}`
      : `tất cả sản phẩm trong SEO Queue của store ${storeId}`;
    const searchNote = query.trim()
      ? "\n\nLưu ý: ô tìm kiếm chỉ lọc trên trang đang xem; thao tác này áp dụng cho toàn bộ sản phẩm khớp bộ lọc trạng thái/AI trên store (nếu chỉ muốn xóa theo từ khóa, hãy tick Chọn tất cả trang này rồi bấm Xóa đã chọn)."
      : "";
    const confirmed = window.confirm(
      `Xóa hẳn ${scopeDescription}?\n\nCác sản phẩm Sẵn sàng duyệt (chưa đồng bộ Shopify) cũng sẽ bị hủy hẳn khỏi cả SEO Review. Sản phẩm đang xử lý, đang giao cho lô CLI và lịch sử đã/đang Sync Shopify sẽ được giữ lại an toàn.${searchNote}`,
    );
    if (!confirmed) return;
    setIsBusy(true);
    setNotice(null);
    try {
      const statuses = getStatusesForGroup(statusGroup);
      const excludedIds = [...assignments.keys()];
      const result = await client.clearQueue(storeId, {
        ...(statuses ? { statuses } : {}),
        ...(providerFilter === "all" ? {} : { provider: providerFilter }),
        ...(excludedIds.length > 0 ? { excludeJobIds: excludedIds } : {}),
        cancelReadyReviews: true,
      });
      if (viewingStore.current !== storeId) return;
      setSelectedRows(new Map());
      setSelectedJobId(null);
      setSelectedJob(null);
      setCliRefreshToken(token => token + 1);
      setOffset(0);
      if (offset === 0) await refresh();
      setNotice({
        kind: "success",
        text: formatClearSummary(result, statusGroup === "ready" ? 0 : excludedIds.length),
      });
    } catch (error) {
      if (viewingStore.current === storeId) setNotice({ kind: "error", text: error instanceof Error ? error.message : "Không xóa được Queue." });
    } finally {
      if (viewingStore.current === storeId) setIsBusy(false);
    }
  }

  const summaries = useMemo(() => buildQueueSummaries(queue?.jobs ?? [], queue?.counts), [queue]);
  const visibleSummaries = summaries.filter(summary => summary.key !== "cancelled");
  const filteredJobs = useMemo(
    () => filterQueueJobs(queue?.jobs ?? [], { query, group: statusGroup, provider: providerFilter }),
    [providerFilter, query, queue, statusGroup],
  );
  const totalCount = summaries.reduce((total, summary) => total + summary.count, 0);
  const processingCount = (queue?.counts?.IN_PROGRESS ?? 0) + (queue?.counts?.VALIDATING ?? 0);
  const canClearCurrentView = statusGroup !== "processing" && statusGroup !== "cancelled";
  const deletableCountInScope = !queue || !canClearCurrentView
    ? 0
    : statusGroup === "all" && providerFilter === "all"
      ? Math.max(0, totalCount - processingCount)
      : (queue.filteredCount ?? filteredJobs.length);
  const clearAllLabel = statusGroup === "all" && providerFilter === "all"
    ? "Xóa tất cả"
    : statusGroup !== "all" && providerFilter === "all"
      ? `Xóa tất cả "${STATUS_GROUP_LABELS[statusGroup]}"`
      : "Xóa tất cả đang lọc";
  const canTransferSelectedJob = selectedJob ? TRANSFERABLE_STATUSES.some(status => status === selectedJob.status) : false;
  const retryingJobIds = new Set([...retryingKeys].filter(key => key.startsWith(`${storeId}:`)).map(key => key.slice(storeId.length + 1)));
  const deletingJobIds = new Set([...deletingKeys].filter(key => key.startsWith(`${storeId}:`)).map(key => key.slice(storeId.length + 1)));
  const canSelectJob = (job: GptSeoJob): boolean =>
    !assignments.has(job.id) && !retryingJobIds.has(job.id) && !deletingJobIds.has(job.id) && canDeleteQueueJob(job);
  const selectedCliJobs = [...selectedRows.values()].map(row => row.cliTarget).filter((target): target is CliTarget => target !== null);
  const selectedRetryJobIds = [...selectedRows.entries()].filter(([, row]) => row.canRetry).map(([id]) => id);

  function toggleRows(jobs: readonly GptSeoJob[]): void {
    setSelectedRows(previous => {
      const next = new Map(previous);
      const remove = jobs.every(job => previous.has(job.id));
      for (const job of jobs) {
        if (remove) next.delete(job.id);
        else next.set(job.id, buildSelectedQueueRow(job));
      }
      return next;
    });
  }
  function handleCliStarted(ids: readonly string[] | null): void {
    if (viewingStore.current !== storeId) return;
    setSelectedRows(previous => {
      const next = new Map(previous);
      for (const id of ids ?? []) next.delete(id);
      return next;
    });
    void latestRefresh.current(true).catch(() => undefined);
  }

  return (
    <section className="space-y-3" aria-labelledby="seo-queue-title">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-700">
        <div className="flex flex-wrap items-center gap-4">
          <h1 id="seo-queue-title" className="text-xl font-semibold tracking-tight text-slate-900 dark:text-slate-100">SEO Queue</h1>
          <nav aria-label="Khu vực SEO Queue" className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 dark:border-slate-700 dark:bg-slate-800">
            <button
              type="button"
              aria-pressed={!isAgentPanelOpen}
              aria-controls="seo-queue-workspace"
              onClick={() => setIsAgentPanelOpen(false)}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${!isAgentPanelOpen ? "bg-white text-blue-700 shadow-xs dark:bg-slate-900 dark:text-blue-300" : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"}`}
            >
              <AppIcon name="queue" />Hàng đợi
            </button>
            <button
              type="button"
              aria-pressed={isAgentPanelOpen}
              aria-controls="seo-worker-workspace"
              onClick={() => { setHasOpenedAgentPanel(true); setIsAgentPanelOpen(true); }}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${isAgentPanelOpen ? "bg-white text-blue-700 shadow-xs dark:bg-slate-900 dark:text-blue-300" : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100"}`}
            >
              <AppIcon name="code" />Máy & phiên chạy
            </button>
          </nav>
          <span role="status" className="text-xs text-slate-500 dark:text-slate-400">
            {isBusy ? "Đang cập nhật…" : lastRefreshedAt ? `Cập nhật ${lastRefreshedAt}` : ""}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <StoreSelector stores={stores} selectedStoreId={storeId} isLoading={isStoreListLoading || bulkRetry.isRunning} onChange={handleStoreChange} />
          <button type="button" disabled={isInteractionBusy} onClick={() => void perform(async () => undefined, "Đã cập nhật hàng đợi.")} className={SECONDARY_BUTTON_CLASS_NAME}>
            <AppIcon name="refresh" className={`h-4 w-4 ${isBusy ? "animate-spin" : ""}`} />{isBusy ? "Đang tải…" : "Làm mới"}
          </button>
          <Link className={PRIMARY_BUTTON_CLASS_NAME} to={`/seo-review?storeId=${encodeURIComponent(storeId)}`}>Mở SEO Review<AppIcon name="arrow" /></Link>
        </div>
      </header>

      {notice && (
        <div role={notice.kind === "error" ? "alert" : "status"} className={`flex items-start gap-2.5 rounded-lg border px-3.5 py-2.5 text-xs sm:text-sm ${notice.kind === "success" ? "border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300" : "border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300"}`}>
          <span aria-hidden="true">{notice.kind === "success" ? "✓" : "!"}</span><span>{notice.text}</span>
        </div>
      )}

      <div id="seo-queue-workspace" hidden={isAgentPanelOpen} className="space-y-3">
      <div className="flex flex-wrap items-center gap-2" aria-label="Tổng quan hàng đợi của store">
        <button
          type="button"
          disabled={isInteractionBusy}
          aria-pressed={statusGroup === "all"}
          onClick={() => { setOffset(0); setStatusGroup("all"); }}
          className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:cursor-wait ${
            statusGroup === "all"
              ? "border-blue-500 bg-blue-50 text-blue-700 ring-1 ring-blue-500/40 dark:border-blue-400 dark:bg-blue-950/50 dark:text-blue-300"
              : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-slate-500"
          }`}
        >
          <span>Tất cả</span>
          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-semibold tabular-nums text-slate-800 dark:bg-slate-800 dark:text-slate-200">
            {queue ? totalCount : "—"}
          </span>
        </button>

        {visibleSummaries.map(summary => (
          <button
            key={summary.key}
            type="button"
            disabled={isInteractionBusy}
            aria-pressed={statusGroup === summary.key}
            title={summary.description}
            onClick={() => { setOffset(0); setStatusGroup(current => current === summary.key ? "all" : summary.key); }}
            className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:cursor-wait ${
              statusGroup === summary.key
                ? "border-blue-500 bg-blue-50 text-blue-700 ring-1 ring-blue-500/40 dark:border-blue-400 dark:bg-blue-950/50 dark:text-blue-300"
                : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-slate-500"
            }`}
          >
            <span>{summary.label}</span>
            <span className={`text-sm font-semibold tabular-nums ${summary.accentClassName}`}>
              {queue ? summary.count : "—"}
            </span>
          </button>
        ))}

        {queue && queue.activeBatches.length > 0 && (
          <button
            type="button"
            onClick={() => { setHasOpenedAgentPanel(true); setIsAgentPanelOpen(true); }}
            className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-xs font-medium text-blue-800 hover:bg-blue-100 dark:border-blue-800 dark:bg-blue-950/50 dark:text-blue-200"
          >
            <AppIcon name="clock" />{queue.activeBatches.length} batch đang chạy
          </button>
        )}
      </div>

      <section id="queue-list-title" className="scroll-mt-20 overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900" aria-label="Sản phẩm trong hàng đợi">
        <CliQueuePanel key={storeId} store={storeId} query={query} selected={selectedCliJobs} selectionCount={selectedRows.size} isQueueBusy={isInteractionBusy || hasQueueLoadError} refreshToken={cliRefreshToken}
          onStarted={handleCliStarted} onAssignments={handleAssignments} onClearSelection={() => setSelectedRows(new Map())}
          onProgress={() => { void refresh(true).catch(() => undefined); }}
          mode={(providerFilter === "all" || providerFilter === "codex_mcp") && (statusGroup === "waiting" || statusGroup === "all") ? "waiting" :
            (providerFilter === "all" || providerFilter === "codex_mcp") && statusGroup === "attention" ? "attention" : null}>
          {({ startJob, blockedReason, refreshing, assignedInFilter }) => {
            const isRowSelectable = (job: GptSeoJob): boolean => canSelectJob(job) && (!refreshing || job.settings.provider !== "codex_mcp");
            const selectablePageJobs = filteredJobs.filter(isRowSelectable);
            const selectedOnPageCount = selectablePageJobs.filter(job => selectedRows.has(job.id)).length;
            const isAllPageSelected = selectablePageJobs.length > 0 && selectedOnPageCount === selectablePageJobs.length;
            const isPageIndeterminate = selectedOnPageCount > 0 && selectedOnPageCount < selectablePageJobs.length;

            return <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2.5 dark:border-slate-700">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex h-9 cursor-pointer select-none items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                    <input
                      type="checkbox"
                      aria-label="Chọn tất cả trang này"
                      disabled={isInteractionBusy || selectablePageJobs.length === 0}
                      checked={isAllPageSelected}
                      ref={node => { if (node) node.indeterminate = isPageIndeterminate; }}
                      onChange={() => toggleRows(selectablePageJobs)}
                      className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500 disabled:opacity-40"
                    />
                    <span>Chọn trang ({selectablePageJobs.length})</span>
                  </label>

                  <label className="relative">
                    <span className="sr-only">Tìm sản phẩm trong trang này</span>
                    <span aria-hidden="true" className="pointer-events-none absolute left-2.5 top-2.5 text-slate-400"><AppIcon name="search" className="h-4 w-4" /></span>
                    <input
                      className="h-9 w-56 rounded-lg border border-slate-300 bg-white pl-8 pr-2.5 text-xs text-slate-900 placeholder:text-slate-500 focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-600/20 sm:w-64 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      value={query}
                      disabled={bulkRetry.isRunning}
                      onChange={event => setQuery(event.target.value)}
                      placeholder="Tìm ASIN, tên, job ID…"
                    />
                  </label>

                  <label>
                    <span className="sr-only">Lọc AI xử lý</span>
                    <select
                      className="h-9 rounded-lg border border-slate-300 bg-white px-2.5 text-xs text-slate-900 focus:border-blue-500 focus-visible:ring-2 focus-visible:ring-blue-600/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                      value={providerFilter}
                      disabled={isInteractionBusy}
                      onChange={event => { setOffset(0); setProviderFilter(event.target.value as QueueProviderFilter); }}
                    >
                      <option value="all">Mọi AI</option>
                      <option value="codex_mcp">Codex MCP</option>
                      <option value="gemini">Gemini</option>
                      <option value="custom_gpt">GPT Custom</option>
                    </select>
                  </label>

                  {(query || providerFilter !== "all") && (
                    <button
                      type="button"
                      disabled={isInteractionBusy}
                      onClick={() => { setOffset(0); setQuery(""); setProviderFilter("all"); }}
                      className="text-xs font-medium text-blue-700 hover:underline dark:text-blue-300"
                    >
                      Xóa lọc
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {selectedRows.size > 0 && (
                    <>
                      <button
                        type="button"
                        disabled={isInteractionBusy}
                        onClick={() => setSelectedRows(new Map())}
                        className="inline-flex h-9 items-center rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                      >
                        Bỏ chọn ({selectedRows.size})
                      </button>
                      <button
                        type="button"
                        disabled={isInteractionBusy || deletingJobIds.size > 0}
                        onClick={() => void handleDeleteSelected()}
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-rose-600 bg-rose-600 px-3 text-xs font-semibold text-white hover:bg-rose-700 disabled:opacity-50 dark:border-rose-700 dark:bg-rose-700 dark:hover:bg-rose-600"
                      >
                        <AppIcon name="trash" />
                        Xóa đã chọn ({selectedRows.size})
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    disabled={isInteractionBusy || hasQueueLoadError || deletableCountInScope === 0}
                    title={!canClearCurrentView ? "Không thể xóa nhóm trạng thái đang xử lý hoặc đã hủy" : undefined}
                    onClick={() => void handleClearQueue()}
                    className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-rose-200 px-3 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-40 dark:border-rose-800 dark:text-rose-300 dark:hover:bg-rose-950/50"
                  >
                    <AppIcon name="trash" />
                    {clearAllLabel}
                  </button>
                </div>
              </div>

              {statusGroup === "attention" && <QueueBulkRetryControls selectedCount={selectedRetryJobIds.length} totalCount={queue?.filteredCount === undefined ? undefined : Math.max(0, queue.filteredCount - assignedInFilter)}
                isDisabled={isBusy || retryingJobIds.size > 0 || deletingJobIds.size > 0 || hasQueueLoadError} hasPageSearch={Boolean(query.trim())}
                isRunning={bulkRetry.isRunning} run={bulkRetry.run} error={bulkRetry.error}
                onSelected={() => void bulkRetry.start(selectedRetryJobIds)} onAll={() => void bulkRetry.start()}
                onResume={() => void bulkRetry.resume()} onStop={bulkRetry.stop} />}
              {hasQueueLoadError ? (
                <div className="px-6 py-12 text-center"><AppIcon name="warning" className="mx-auto h-6 w-6 text-amber-600" /><h3 className="mt-3 font-medium text-slate-900 dark:text-slate-100">Chưa tải được hàng đợi</h3><p className="mt-2 text-sm text-slate-500 dark:text-slate-400">Trạng thái có thể đã thay đổi. Làm mới để kiểm tra trước khi thao tác.</p><button type="button" disabled={isInteractionBusy} className={`${SECONDARY_BUTTON_CLASS_NAME} mt-4`} onClick={() => void perform(async () => undefined, "Đã cập nhật hàng đợi.")}>Tải lại hàng đợi</button></div>
              ) : queue === null ? (
                <div className="grid grid-cols-2 gap-2.5 p-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7" role="status" aria-label="Đang tải hàng đợi">
                  {Array.from({ length: 12 }, (_, idx) => <div key={idx} className="aspect-[4/5] animate-pulse rounded-lg bg-slate-100 dark:bg-slate-800" />)}
                </div>
              ) : filteredJobs.length > 0 ? (
                <QueueJobsTable
                  jobs={filteredJobs}
                  isBusy={isInteractionBusy}
                  showStatusBadge={statusGroup === "all"}
                  retryingJobIds={retryingJobIds}
                  deletingJobIds={deletingJobIds}
                  offset={offset}
                  canSelectJob={isRowSelectable}
                  selectedJobIds={new Set(selectedRows.keys())}
                  onToggleSelection={jobId => toggleRows(filteredJobs.filter(job => job.id === jobId && isRowSelectable(job)))}
                  onTogglePage={toggleRows}
                  cliBlockedReason={blockedReason}
                  assignments={assignments}
                  onProcessJob={job => startJob({ id: job.id, mode: canRetryJob(job) ? "attention" : "waiting" })}
                  onOpenJob={handleOpenJob}
                  onRetryJob={job => void handleRetryJob(job)}
                  onDeleteJob={job => void handleDeleteJob(job)}
                />
              ) : (
                <div className="px-6 py-12 text-center"><AppIcon name="queue" className="mx-auto h-7 w-7 text-slate-400" /><h3 className="mt-3 font-medium text-slate-900 dark:text-slate-100">{totalCount === 0 ? "Chưa có sản phẩm trong hàng đợi" : "Không có sản phẩm khớp bộ lọc trên trang này"}</h3><p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400">{totalCount === 0 ? "Sản phẩm được gửi sang SEO sẽ xuất hiện tại đây." : "Thử đổi trạng thái, xóa từ khóa hoặc chuyển trang."}</p></div>
              )}
            </>;
          }}
        </CliQueuePanel>
        {queue && (queue.jobs.length > 0 || offset > 0) && (
          <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2.5 text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400"><span>Trang {Math.floor(offset / 50) + 1} · {filteredJobs.length}/{queue.jobs.length} sản phẩm trên trang</span><div className="flex gap-2"><button type="button" disabled={offset === 0 || isInteractionBusy} onClick={() => handlePageChange(Math.max(0, offset - 50))} className={SECONDARY_BUTTON_CLASS_NAME}>Trang trước</button><button type="button" disabled={queue.nextOffset === null || isInteractionBusy} onClick={() => handlePageChange(queue.nextOffset ?? offset)} className={SECONDARY_BUTTON_CLASS_NAME}>Trang sau</button></div></div>
        )}
      </section>

      </div>

      <section id="seo-worker-workspace" hidden={!isAgentPanelOpen} className="space-y-5" aria-label="Máy và phiên chạy SEO">
        {hasOpenedAgentPanel && <AgentAccessPanel key={storeId} client={client} storeId={storeId} />}
        {queue && queue.activeBatches.length > 0 && <section className="overflow-hidden rounded-lg border border-blue-200 bg-blue-50 dark:border-blue-800 dark:bg-blue-950/50" aria-labelledby="active-batches-title">
          <h2 id="active-batches-title" className="border-b border-blue-200 px-4 py-3 text-sm font-medium text-blue-800 dark:border-blue-800 dark:text-blue-200">Batch đang được xử lý ({queue.activeBatches.length})</h2>
          <div className="divide-y divide-blue-200 dark:divide-blue-800">{queue.activeBatches.map(batch => <div key={batch.id} className="flex items-center justify-between gap-4 px-4 py-3">
            <div className="min-w-0 text-blue-800 dark:text-blue-200"><p className="text-sm font-medium">{getBatchOwnerLabel(batch.ownerId)} · {getProviderPresentation(batch.provider).label}</p><p className="mt-1 truncate font-mono text-xs">{batch.id}</p><p className="mt-1 text-xs">{batch.jobs.length} sản phẩm · hết hạn {new Date(batch.expiresAt).toLocaleString("vi-VN")}</p></div>
            <button type="button" disabled={isInteractionBusy} onClick={() => void perform(() => client.release(storeId, batch.id), `Đã thu hồi batch của ${getBatchOwnerLabel(batch.ownerId)}.`)} className={SECONDARY_BUTTON_CLASS_NAME}>Thu hồi</button>
          </div>)}</div>
        </section>}
        <details className="group rounded-lg border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-4 px-5 py-4">
            <div>
              <h2 className="font-medium text-slate-900 dark:text-slate-100">Cấu hình SEO mặc định của store</h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{settings ? `${getProviderPresentation(settings.provider).label} · ${settings.batchSize} sản phẩm/lượt · ${settings.language}` : "Đang tải cấu hình…"}</p>
            </div>
            <span className="text-slate-500 transition group-open:rotate-180 dark:text-slate-400" aria-hidden="true">⌄</span>
          </summary>
          {settings && (
            <form className="grid gap-5 border-t border-slate-200 px-5 py-5 lg:grid-cols-2 dark:border-slate-700" onSubmit={event => { event.preventDefault(); void perform(() => client.configure(storeId, settings), "Đã lưu cấu hình xử lý SEO."); }}>
              <label className="space-y-2"><span className="block text-sm font-medium text-slate-700 dark:text-slate-300">AI xử lý</span><select className={`${FIELD_CLASS_NAME} w-full`} value={settings.provider} onChange={event => handleProviderChange(event.target.value)}><option value="gemini">Gemini — tự động qua API</option><option value="custom_gpt">GPT Custom — xử lý thủ công</option><option value="codex_mcp">Codex MCP — xử lý thủ công</option></select><span className="block text-xs text-slate-500 dark:text-slate-400">Áp dụng cho Auto SEO / SEO Performance của store này; Amazon/Etsy Crawler luôn dùng Codex MCP.</span></label>
              <div className="grid grid-cols-2 gap-3"><label className="space-y-2"><span className="block text-sm font-medium text-slate-700 dark:text-slate-300">Số sản phẩm mỗi lượt</span><input className={`${FIELD_CLASS_NAME} w-full`} type="number" min={1} max={10} value={settings.batchSize} onChange={event => setSettings({ ...settings, batchSize: Number(event.target.value) })} /></label><label className="space-y-2"><span className="block text-sm font-medium text-slate-700 dark:text-slate-300">Ngôn ngữ đầu ra</span><input className={`${FIELD_CLASS_NAME} w-full`} value={settings.language} onChange={event => setSettings({ ...settings, language: event.target.value })} /></label></div>
              <label className="space-y-2 lg:col-span-2"><span className="block text-sm font-medium text-slate-700 dark:text-slate-300">Quy tắc nội dung</span><textarea className={`${FIELD_CLASS_NAME} min-h-24 w-full resize-y`} value={settings.instructions} onChange={event => setSettings({ ...settings, instructions: event.target.value })} /></label>
              <div className="lg:col-span-2"><button type="submit" disabled={isInteractionBusy} className={PRIMARY_BUTTON_CLASS_NAME}>Lưu cấu hình</button></div>
            </form>
          )}
        </details>
      </section>

      {selectedJobId && (
        <div ref={jobDialogRef} tabIndex={-1} className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-labelledby="job-detail-title">
          <button type="button" tabIndex={-1} aria-label="Đóng chi tiết sản phẩm" onClick={() => setSelectedJobId(null)} className="absolute inset-0 bg-slate-900/30 backdrop-blur-sm" />
          <aside className="absolute inset-y-0 right-0 w-full max-w-[760px] overflow-y-auto border-l border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-sm">
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-5 py-4 backdrop-blur"><div><p className="text-xs font-medium uppercase tracking-wide text-blue-700 dark:text-blue-300">Chi tiết sản phẩm</p><h2 id="job-detail-title" className="mt-1 max-w-xl line-clamp-2 font-semibold text-slate-900 dark:text-slate-100">{selectedJob ? getJobSourceTitle(selectedJob) : "Đang tải…"}</h2></div><button type="button" aria-label="Đóng" onClick={() => setSelectedJobId(null)} className="rounded-lg p-2 text-slate-600 dark:text-slate-400 transition hover:bg-slate-50 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-slate-100">✕</button></div>
            {selectedJob ? <QueueJobDetail job={selectedJob} storeId={storeId} isBusy={isInteractionBusy || assignments.has(selectedJob.id) || retryingJobIds.has(selectedJob.id)} canTransfer={canTransferSelectedJob} onRetry={() => void handleRetryJob(selectedJob)} onTransfer={provider => void perform(() => client.transfer(storeId, selectedJob.id, provider), `Đã chuyển sang ${getProviderPresentation(provider).label}.`)} /> : <div className="space-y-3 p-5" aria-label="Đang tải chi tiết sản phẩm">{[1, 2, 3, 4].map(row => <div key={row} className="h-20 animate-pulse rounded-lg bg-white dark:bg-slate-900" />)}</div>}
          </aside>
        </div>
      )}
    </section>
  );
}
