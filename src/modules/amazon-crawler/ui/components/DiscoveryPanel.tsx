import { useEffect, useRef, useState, type ReactNode } from "react";

import { AmazonAsinLink } from "../../../../shared/components/AmazonAsinLink";
import { normalizeEtsyListingId } from "../../etsy-input";
import { notifyUser } from "../../../../shared/utils";
import type {
  DiscoveryClient,
  DiscoveryRow,
  DiscoverySnapshot,
  ReviewAction,
  ShopifySeedsResponse,
} from "../../discovery-client";
import { CRAWLER_BTN_ACTIVE, CRAWLER_BTN_DANGER, CRAWLER_BTN_PRIMARY, CRAWLER_BTN_SECONDARY, CRAWLER_FIELD } from "../crawler-ui-tokens";

interface Props {
  store: string;
  client: DiscoveryClient;
  storeControl?: ReactNode;
  source?: "amazon" | "etsy";
  onSourceChange?: (source: "amazon" | "etsy") => void;
  onTransfer?: (ids: string[]) => void;
}

const panel = "space-y-3.5 rounded-xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-700 dark:bg-slate-900";
const fieldLabel = "grid gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-300";
const groupLabels = {missing: "Chưa có trên Shopify", existing: "Đã có trên Shopify", unknown: "Chờ kiểm tra", review: "Cần xem lại", reject: "Không phù hợp"};
const states: Record<string, string> = {queued: "Chờ Agent nhận việc", running: "Đang tìm trên Amazon", checking: "Đang đối chiếu Shopify", paused: "Đã tạm dừng", done: "Hoàn tất"};

export function DiscoveryPanel({store, client, storeControl, source = "amazon", onSourceChange, onTransfer}: Props): React.JSX.Element {
  const isEtsy = source === "etsy";
  const groups = isEtsy ? {...groupLabels, existing: "Đã có trên Shopify hoặc FFP"} : groupLabels;
  const idLabel = isEtsy ? "Listing ID" : "ASIN";
  const [manualSeeds, setManualSeeds] = useState("");
  const [snapshot, setSnapshot] = useState<DiscoverySnapshot | null>(null);
  const [runId, setRunId] = useState("");
  const [revision, refresh] = useState(0);
  const [keyword, setKeyword] = useState("");
  const [target, setTarget] = useState("");
  const [formMode, setFormMode] = useState<"keyword" | "seeds">("keyword");
  const [expandSimilar, setExpandSimilar] = useState(true);
  const [maxSearchPages, setMaxSearchPages] = useState(3);
  const [seedCollection, setSeedCollection] = useState("");
  const [seedStatus, setSeedStatus] = useState<"ACTIVE" | "ALL">("ALL");
  const [includeExpanded, setIncludeExpanded] = useState(false);
  const [shopifySeedPreview, setShopifySeedPreview] = useState<ShopifySeedsResponse | null>(null);
  const [shopifySeedsLoading, setShopifySeedsLoading] = useState(false);
  const [shopifySeedsError, setShopifySeedsError] = useState("");
  const [seedReloadTick, setSeedReloadTick] = useState(0);
  const preferenceKey = "ffp.asin-discovery.agent." + store;
  const runnerPreferenceKey = "ffp.asin-discovery.runner." + store;
  const [agentId, setAgentId] = useState(() => {
    try { return localStorage.getItem(preferenceKey) ?? ""; } catch { return ""; }
  });
  const [runnerId, setRunnerId] = useState<"codex" | "agy" | "">(() => {
    try {
      const saved = localStorage.getItem(runnerPreferenceKey);
      return saved === "codex" || saved === "agy" ? saved : "";
    } catch {
      return "";
    }
  });
  const [group, setGroup] = useState<keyof typeof groups>("missing");
  const [limit, setLimit] = useState(84);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [loadError, setLoadError] = useState("");
  const mutationVersionRef = useRef(0);
  const inFlightMutationsRef = useRef(0);
  useEffect(() => {
    const control = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load(): Promise<void> {
      const versionBeforeRead = mutationVersionRef.current;
      try {
        const next = await client.read(store, runId, control.signal, source);
        if (
          !control.signal.aborted
          && inFlightMutationsRef.current === 0
          && mutationVersionRef.current === versionBeforeRead
        ) {
          setSnapshot(next);
          setLoadError("");
        }
      } catch (error) {
        if (!control.signal.aborted) setLoadError(error instanceof Error ? error.message : "Lỗi kết nối.");
      } finally {
        if (!control.signal.aborted) timer = setTimeout(() => void load(), 5000);
      }
    }
    void load();
    return () => {control.abort(); clearTimeout(timer);};
  }, [store, client, runId, revision, source]);
  const machines = snapshot?.machines;
  const machine = machines?.find(choice => choice.id === agentId);
  const lanes = machine?.lanes ?? [];
  const lane = lanes.find(item => item.runner === runnerId)
    ?? lanes.find(item => !item.reason)
    ?? lanes.find(item => item.runner === machine?.runner)
    ?? lanes[0];
  useEffect(() => {
    if (!agentId && machines?.length === 1) setAgentId(machines[0].id);
  }, [agentId, machines]);
  useEffect(() => {
    if (agentId) {
      try { localStorage.setItem(preferenceKey, agentId); } catch { /* The selection works without browser storage. */ }
    }
  }, [agentId, preferenceKey]);
  useEffect(() => {
    if (runnerId) {
      try { localStorage.setItem(runnerPreferenceKey, runnerId); } catch { /* The selection works without browser storage. */ }
    }
  }, [runnerId, runnerPreferenceKey]);
  const activeReason = lane ? lane.reason : (machine?.reason ?? "");
  const activeRunner = lane ? lane.runner : machine?.runner;
  const activeModel = lane ? lane.model : (machine?.model ?? "");
  const activeEffort = lane ? lane.effort : (machine?.effort ?? null);
  const supportsSimilar = Boolean(isEtsy ? machine?.etsyDiscovery : machine?.similarDiscovery);
  useEffect(() => {
    setSeedCollection("");
    setShopifySeedPreview(null);
    setShopifySeedsError("");
  }, [store]);
  useEffect(() => {
    if (formMode !== "seeds") return;
    const control = new AbortController();
    setShopifySeedsLoading(true);
    setShopifySeedsError("");
    void client
      .shopifySeeds(
        store,
        {
          sourcePlatform: source,
          collectionId: seedCollection,
          status: seedStatus,
          limit: 20,
          includeExpanded,
        },
        control.signal,
      )
      .then(result => {
        if (!control.signal.aborted) {
          setShopifySeedPreview(result);
          setShopifySeedsError("");
        }
      })
      .catch((error: unknown) => {
        if (!control.signal.aborted) {
          setShopifySeedsError(error instanceof Error ? error.message : "Chưa tải được ASIN mẫu từ Shopify.");
        }
      })
      .finally(() => {
        if (!control.signal.aborted) setShopifySeedsLoading(false);
      });
    return () => {
      control.abort();
    };
  }, [formMode, store, client, seedCollection, seedStatus, includeExpanded, seedReloadTick]);
  const machineIssue = !snapshot || loadError ? ""
    : !machines ? "Server cần được cập nhật để chọn máy xử lý."
    : agentId && !machine ? "Máy bạn chọn đã ngắt kết nối. Mở lại Windows Agent hoặc chọn máy khác."
    : !machines.length ? "Chưa có Windows Agent hỗ trợ tìm " + idLabel + ". Hãy cập nhật Agent."
    : activeReason
    ? activeReason
    : formMode === "seeds" && !supportsSimilar
      ? "Máy đã chọn cần cập nhật Windows Agent để mở rộng sản phẩm tương tự."
      : "";
  const canUseMachine = Boolean(machine && !activeReason && !loadError && !busy);
  const canSubmitStart = formMode === "keyword"
    ? canUseMachine && Boolean(keyword.trim())
    : canUseMachine && supportsSimilar && (Boolean(manualSeeds.trim()) || (!shopifySeedsLoading && Boolean(shopifySeedPreview && shopifySeedPreview.availableCount > 0)));
  const run = snapshot?.run;
  const lastCaptchaNotifiedRef = useRef("");
  useEffect(() => {
    const captchaKey = run && run.status === "running" && run.waitingCaptcha ? `${run.id}:${run.currentSeedAsin ?? run.page}` : "";
    if (!captchaKey) {
      lastCaptchaNotifiedRef.current = "";
      return;
    }
    if (lastCaptchaNotifiedRef.current === captchaKey) return;
    lastCaptchaNotifiedRef.current = captchaKey;
    notifyUser({
      title: "⚠️ Tìm ASIN cần xác minh CAPTCHA",
      message: "Amazon yêu cầu giải CAPTCHA trên cửa sổ trình duyệt máy Windows (chờ tối đa 3 phút). Giải xong hệ thống sẽ tự tiếp tục.",
      type: "warning",
      sound: "alert",
      url: "/amazon-crawler",
    });
  }, [run]);
  const canResume = canUseMachine || Boolean(run?.canResumeWithSavedCli && machine?.id === run.agent && !busy && !loadError);
  const rows = snapshot?.rows ?? [];
  const resultGroup = (row: DiscoveryRow): keyof typeof groups => {
    if (row.fit === "reject" || row.fit === "review") return row.fit;
    if (row.status === "existing") return "existing";
    if (run?.screening && row.fit !== "match") return "unknown";
    return row.status;
  };
  const matches = rows.filter(row => resultGroup(row) === "missing");
  const visible = rows.filter(row => resultGroup(row) === group);
  const selected = matches.filter(r => r.decision === "selected").map(r => r.asin);
  async function act(fn: () => Promise<void>): Promise<void> {
    if (busy) return;
    setBusy(true); setMessage("");
    try {await fn(); refresh(n => n + 1);}
    catch (error) {setMessage(error instanceof Error ? error.message : "Thao tác chưa thành công.");}
    finally {setBusy(false);}
  }
  function handleStart(): void {
    if (!canSubmitStart || !machine) return;
    const runnerChoice = { sourcePlatform: source, ...(lanes.length > 1 && lane ? { runner: lane.runner } : {}) };
    const parsedTarget = target ? Number(target) : null;
    if (formMode === "keyword") {
      const useExpand = expandSimilar && supportsSimilar;
      void act(async () => {
        const id = await client.start(store, {
          agent: machine.id,
          ...runnerChoice,
          mode: useExpand ? "keyword_expand" : "keyword_only",
          keyword: keyword.trim(),
          target: parsedTarget,
          ...(useExpand ? { maxSearchPages } : {}),
        });
        setSnapshot(null); setRunId(id); setGroup("missing"); setLimit(84);
      });
      return;
    }
    void act(async () => {
      const id = await client.start(store, {
        agent: machine.id,
        ...runnerChoice,
        mode: "similar_from_seeds",
        ...(manualSeeds.trim() ? {
          seedSource: "manual" as const,
          seedListingIds: [...new Set(manualSeeds.trim().split(/\s+/).map(normalizeEtsyListingId))],
        } : { seedSource: "shopify" as const }),
        seedCollection,
        seedStatus,
        includePreviouslyExpanded: includeExpanded,
        target: parsedTarget,
      });
      setSnapshot(null); setRunId(id); setGroup("missing"); setLimit(84);
    });
  }
  function handleExpandSelected(): void {
    if (!canUseMachine || !machine || !supportsSimilar || selected.length === 0) return;
    const runnerChoice = { sourcePlatform: source, ...(lanes.length > 1 && lane ? { runner: lane.runner } : {}) };
    const parsedTarget = target ? Number(target) : null;
    const seedAsins = selected.slice(0, 50);
    const contextFilter = run?.lastKeyword && !run.lastKeyword.startsWith("similar:") ? run.lastKeyword : "";
    void act(async () => {
      const id = await client.start(store, {
        agent: machine.id,
        ...runnerChoice,
        mode: "similar_from_seeds",
        seedSource: "manual",
        ...(isEtsy ? { seedListingIds: seedAsins } : { seedAsins }),
        seedFilter: contextFilter,
        target: parsedTarget,
      });
      setSnapshot(null); setRunId(id); setGroup("missing"); setLimit(84);
      setMessage("Đã tạo lượt mở rộng sản phẩm tương tự từ " + seedAsins.length + " " + idLabel + " đã chọn.");
    });
  }
  async function update(action: ReviewAction, asins: readonly string[] = [], agent?: string, runner?: "codex" | "agy"): Promise<void> {
    if (!run) return;
    mutationVersionRef.current += 1;
    await client.update(store, run.id, action, asins, agent, runner);
    const next = await client.read(store, run.id, new AbortController().signal, source);
    setSnapshot(next);
  }
  function handleToggleSelection(asins: readonly string[], shouldSelect: boolean): void {
    if (!run || asins.length === 0) return;
    const targetAsins = new Set(asins);
    const nextDecision = shouldSelect ? "selected" : "";
    mutationVersionRef.current += 1;
    inFlightMutationsRef.current += 1;
    setSnapshot(current => current
      ? {
          ...current,
          rows: current.rows.map(row =>
            targetAsins.has(row.asin) ? { ...row, decision: nextDecision } : row,
          ),
        }
      : current);
    void client.update(store, run.id, shouldSelect ? "select" : "clear", asins)
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : "Thao tác chưa thành công.");
        refresh(n => n + 1);
      })
      .finally(() => {
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
      });
  }
  function handleApproveReview(asin: string): void {
    if (!run) return;
    const wasUnknown = rows.some(row => row.asin === asin && row.fit === "review" && row.status === "unknown");
    const version = mutationVersionRef.current + 1;
    mutationVersionRef.current = version;
    inFlightMutationsRef.current += 1;
    setSnapshot(current => current
      ? {
          ...current,
          rows: current.rows.map(row =>
            row.asin === asin && row.fit === "review"
              ? { ...row, fit: "match", status: row.status === "unknown" ? "missing" : row.status }
              : row,
          ),
        }
      : current);
    void client.update(store, run.id, "approve_review", [asin])
      .then(async () => {
        if (!wasUnknown) return;
        const next = await client.read(store, run.id, new AbortController().signal, source);
        if (mutationVersionRef.current === version) {
          setSnapshot(next);
          const resolved = next.rows.find(row => row.asin === asin);
          if (resolved?.status === "existing") {
            setMessage(asin + " đã được chuyển sang nhóm " + groups.existing + ".");
          }
        }
      })
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : "Thao tác chưa thành công.");
        refresh(n => n + 1);
      })
      .finally(() => {
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
      });
  }
  async function handleExport(file: boolean): Promise<void> {
    const text = selected.join("\n");
    if (file) {
      const url = URL.createObjectURL(new Blob([text], {type: "text/plain;charset=utf-8"}));
      const a = document.createElement("a"); a.href = url; a.download = store + (isEtsy ? "-etsy.txt" : "-asins.txt"); a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } else await navigator.clipboard.writeText(text);
    await update("exported", selected);
    setMessage("Đã xuất " + selected.length + " " + idLabel + ".");
  }
  function handleRemoveResults(asins: string[], skipConfirm = false): void {
    if (!run || asins.length === 0) return;
    const description = asins.length === 1 ? asins[0] : asins.length + " " + idLabel;
    if (!skipConfirm && !window.confirm("Xóa " + description + " khỏi kết quả của lượt tìm này?")) return;
    const removed = new Set(asins);
    mutationVersionRef.current += 1;
    inFlightMutationsRef.current += 1;
    setSnapshot(current => current
      ? {
          ...current,
          rows: current.rows.filter(row => !removed.has(row.asin)),
        }
      : current);
    void client.update(store, run.id, "remove_results", asins)
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : "Thao tác chưa thành công.");
        refresh(n => n + 1);
      })
      .finally(() => {
        inFlightMutationsRef.current = Math.max(0, inFlightMutationsRef.current - 1);
      });
  }
  function handleDeleteRun(): void {
    if (!run) return;
    const verb = ["done", "paused"].includes(run.status) ? "Xóa" : "Dừng và xóa";
    if (!window.confirm(verb + " lượt tìm “" + (run.request || run.niche) + "” cùng toàn bộ " + rows.length + " kết quả?")) return;
    void act(async () => {
      await client.update(store, run.id, "delete_run", []);
      setSnapshot(null); setRunId(""); setGroup("missing"); setLimit(84);
      setMessage("Đã xóa lượt tìm.");
    });
  }
  return <div className="space-y-4">
    <form className={panel} onSubmit={event => { event.preventDefault(); handleStart(); }}>
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-slate-200 pb-3 dark:border-slate-700">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Chế độ tìm sản phẩm">
          {onSourceChange && <label className="flex items-center gap-2 text-sm font-medium">
            Nguồn tìm kiếm
            <select className={CRAWLER_FIELD} value={source} disabled={busy}
              onChange={event => onSourceChange(event.target.value === "etsy" ? "etsy" : "amazon")}>
              <option value="amazon">Amazon</option><option value="etsy">Etsy</option>
            </select>
          </label>}
          <button
            type="button"
            aria-pressed={formMode === "keyword"}
            className={formMode === "keyword" ? CRAWLER_BTN_ACTIVE : CRAWLER_BTN_SECONDARY}
            onClick={() => setFormMode("keyword")}
          >
            Theo từ khóa
          </button>
          <button
            type="button"
            aria-pressed={formMode === "seeds"}
            className={formMode === "seeds" ? CRAWLER_BTN_ACTIVE : CRAWLER_BTN_SECONDARY}
            onClick={() => setFormMode("seeds")}
          >
            Từ {idLabel} mẫu
          </button>
        </div>
        {formMode === "keyword" ? (
          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-700 dark:text-slate-300">
            <label className="inline-flex cursor-pointer items-center gap-2 font-medium">
              <input
                type="checkbox"
                className="h-4 w-4 cursor-pointer accent-blue-600"
                disabled={busy || !supportsSimilar}
                checked={expandSimilar && supportsSimilar}
                onChange={e => setExpandSimilar(e.target.checked)}
              />
              <span>Tự mở rộng SP tương tự</span>
            </label>
            {expandSimilar && supportsSimilar && (
              <label className="inline-flex items-center gap-1.5 font-medium">
                <span>Số trang/từ khóa</span>
                <select
                  aria-label="Số trang tối đa mỗi từ khóa"
                  className="h-8 rounded-lg border border-slate-300 bg-white px-2 text-xs font-medium text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  disabled={busy}
                  value={maxSearchPages}
                  onChange={e => setMaxSearchPages(Number(e.target.value))}
                >
                  {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n} trang{n === 3 ? " (mặc định)" : ""}</option>)}
                </select>
              </label>
            )}
            {machine && !supportsSimilar && (
              <span className="text-slate-500 dark:text-slate-400">Cập nhật Windows Agent để bật mở rộng SP tương tự</span>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-700 dark:text-slate-300">
            <label className="inline-flex cursor-pointer items-center gap-2 font-medium">
              <input
                type="checkbox"
                className="h-4 w-4 cursor-pointer accent-blue-600"
                disabled={busy}
                checked={includeExpanded}
                onChange={e => setIncludeExpanded(e.target.checked)}
              />
              <span>Gồm cả {idLabel} đã từng mở rộng</span>
            </label>
            {shopifySeedsLoading ? (
              <span className="text-slate-500 dark:text-slate-400">Đang tải {idLabel} mẫu từ store…</span>
            ) : shopifySeedsError ? (
              <span className="inline-flex items-center gap-2 font-medium text-amber-700 dark:text-amber-300">
                <span>{shopifySeedsError}</span>
                <button type="button" className={CRAWLER_BTN_SECONDARY} onClick={() => setSeedReloadTick(n => n + 1)}>Tải lại</button>
              </span>
            ) : shopifySeedPreview ? (
              <span className="inline-flex h-7 items-center rounded-md border border-slate-200 bg-slate-50 px-2.5 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                {shopifySeedPreview.excludedCount > 0
                  ? <>Còn <strong className="mx-1">{shopifySeedPreview.availableCount}</strong>/{shopifySeedPreview.totalMatched} {idLabel} mẫu chưa mở rộng</>
                  : <>Sẵn sàng <strong className="mx-1">{shopifySeedPreview.availableCount}</strong> {idLabel} mẫu từ store</>}
              </span>
            ) : null}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-end gap-3">
        {storeControl}
        <label className={fieldLabel}><span>Máy xử lý</span><select className={CRAWLER_FIELD} disabled={busy || !machines?.length}
          value={agentId} onChange={e => {
            setAgentId(e.target.value);
            setRunnerId("");
            try { localStorage.removeItem(runnerPreferenceKey); } catch { /* The selection works without browser storage. */ }
          }}>
          {!machine && <option value={agentId} disabled>{!snapshot ? "Đang tải máy…" : agentId ? "Máy đã ngắt kết nối"
            : machines?.length ? "Chọn Windows Agent" : "Chưa có máy"}</option>}
          {machines?.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
        </select></label>
        {lanes.length > 1 && machine && (
          <label className={fieldLabel}><span>CLI xử lý</span><select className={CRAWLER_FIELD} disabled={busy}
            value={lane?.runner ?? ""}
            onChange={e => {
              const v = e.target.value;
              if (v === "codex" || v === "agy") setRunnerId(v);
            }}>
            {lanes.map(item => (
              <option key={item.runner} value={item.runner}>
                {item.runner.toUpperCase()}{item.reason ? " · chưa sẵn sàng" : " · sẵn sàng"}
              </option>
            ))}
          </select></label>
        )}
        {formMode === "keyword" ? (
          <label className={`${fieldLabel} min-w-56 flex-1`}>
            <span>Từ khóa muốn tìm</span>
            <input required className={CRAWLER_FIELD} maxLength={160} value={keyword} onChange={e => setKeyword(e.target.value)} placeholder="Ví dụ: leather handbag christmas" />
          </label>
        ) : (
          <>
            {isEtsy && <label className={`${fieldLabel} min-w-52 flex-1`}>
              <span>Listing mẫu Etsy</span>
              <textarea className={CRAWLER_FIELD} rows={2} value={manualSeeds}
                placeholder="Tối đa 50 ID hoặc URL. Để trống để lấy mẫu từ Shopify."
                onChange={event => setManualSeeds(event.target.value)} />
            </label>}
            <label className={`${fieldLabel} min-w-52 flex-1`}>
              <span>Collection Shopify</span>
              <select className={CRAWLER_FIELD} disabled={busy || Boolean(manualSeeds.trim())} value={seedCollection} onChange={e => setSeedCollection(e.target.value)}>
                <option value="">Tất cả collection của store</option>
                {(shopifySeedPreview?.collections ?? []).map(col => (
                  <option key={col.id} value={col.id}>{col.title}</option>
                ))}
              </select>
            </label>
            <label className={`${fieldLabel} w-32`}>
              <span>Trạng thái</span>
              <select className={CRAWLER_FIELD} disabled={busy || Boolean(manualSeeds.trim())} value={seedStatus} onChange={e => setSeedStatus(e.target.value === "ACTIVE" ? "ACTIVE" : "ALL")}>
                <option value="ALL">Tất cả</option>
                <option value="ACTIVE">Đang bán</option>
              </select>
            </label>
          </>
        )}
        <label className={`${fieldLabel} w-36`}><span>Số {idLabel} muốn tìm</span><input className={CRAWLER_FIELD} type="number" min="1" step="1" placeholder="Không giới hạn" value={target} onChange={e => setTarget(e.target.value)} /></label>
        <div className="grid gap-1.5">
          <span aria-hidden="true" className="select-none text-xs font-medium text-transparent">Thao tác</span>
          <button type="submit" disabled={!canSubmitStart} className={CRAWLER_BTN_PRIMARY}>Bắt đầu tìm</button>
        </div>
      </div>
      {(activeRunner && activeModel) || machineIssue || formMode === "seeds" ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <p className="text-slate-500 dark:text-slate-400">
            {activeRunner && activeModel
              ? `${lanes.length <= 1 ? activeRunner.toUpperCase() + " · " : ""}${activeModel}${activeEffort ? " · " + activeEffort : ""}`
              : ""}
            {formMode === "seeds"
              ? `${activeRunner && activeModel ? " · " : ""}Tự mở rộng lần lượt các sản phẩm của store cho đến khi đủ số ${idLabel} muốn tìm.`
              : ""}
          </p>
          {machineIssue ? <p role="status" className="font-medium text-amber-700 dark:text-amber-300">{machineIssue}</p> : null}
        </div>
      ) : null}
    </form>
    {(loadError || message) && <p role="status" className={`${panel} text-xs font-medium text-slate-700 dark:text-slate-300`}>{loadError || message}</p>}
    {snapshot && snapshot.runs.length > 0 && <section className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3 dark:border-slate-700">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2.5">
          <label className="flex min-w-56 max-w-md flex-1 items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300">
            <span className="shrink-0">Lượt tìm</span>
            <select aria-label="Lượt tìm" className={CRAWLER_FIELD} disabled={busy} value={run?.id ?? ""} onChange={e => {
              setSnapshot(null); setRunId(e.target.value); setLimit(84);
            }}>
              {snapshot.runs.map(r => <option key={r.id} value={r.id}>{new Date(r.created * 1000).toLocaleString("vi-VN")} · {r.request || "Theo niche của store"}</option>)}
            </select>
          </label>
          {run && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs" role="status">
              <span className={`inline-flex h-7 items-center rounded-md border px-2 font-medium ${
                run.status === "done"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300"
                  : run.status === "paused" || (run.status === "running" && run.waitingCaptcha)
                    ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                    : "border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-800 dark:bg-blue-950/60 dark:text-blue-300"
              }`}>
                <strong>{
                  run.status === "running" && run.waitingCaptcha
                    ? "Chờ giải CAPTCHA"
                    : run.status === "running" && run.pending?.length
                    ? "Đang đánh giá sản phẩm"
                    : run.status === "running" && run.currentSeedAsin
                      ? "Đang lấy SP tương tự"
                      : run.status === "running" && !run.queries.length && run.mode !== "similar_from_seeds"
                        ? "Đang sinh từ khóa"
                        : isEtsy && run.status === "running" ? "Đang tìm trên Etsy" : states[run.status]
                }</strong>
              </span>
              <span className="inline-flex h-7 items-center rounded-md border border-slate-200 bg-slate-50 px-2 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                {run.pages} trang · {rows.length} {idLabel}
              </span>
              {((run.seedsExpanded ?? 0) > 0 || (run.seedQueueCount ?? 0) > 0) ? (
                <span className="inline-flex h-7 items-center rounded-md border border-slate-200 bg-slate-50 px-2 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  {run.target
                    ? `Đã mở rộng ${run.seedsExpanded ?? 0} mẫu`
                    : `Mở rộng ${run.seedsExpanded ?? 0}/${(run.seedsExpanded ?? 0) + (run.seedQueueCount ?? 0)} mẫu`}
                </span>
              ) : null}
              {run.target ? (
                <span className="inline-flex h-7 items-center rounded-md border border-slate-200 bg-slate-50 px-2 font-medium text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
                  {matches.length}/{run.target} {run.screening ? "phù hợp" : "chưa có"}
                </span>
              ) : null}
              <span className="inline-flex h-7 items-center rounded-md border border-slate-200 bg-slate-50 px-2 text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400">
                {run.agentName || snapshot.agentNames?.[run.agent] || run.agent} · {run.runner.toUpperCase()} ({run.model}{run.effort && !run.model.endsWith("-" + run.effort) ? " · " + run.effort : ""})
              </span>
              {run.status !== "checking" && run.pending?.length ? (
                <span className="inline-flex h-7 items-center rounded-md border border-slate-200 bg-slate-50 px-2 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  {run.lastSourceKind === "similar" && run.lastSeedAsin ? <>Tương tự <AmazonAsinLink asin={run.lastSeedAsin} amazon={!isEtsy} /></> : run.lastKeyword} · nhóm {Math.min(run.pending.length, run.assessmentLimit ?? 12)}
                </span>
              ) : run.status !== "done" && run.currentSeedAsin ? (
                <span className="inline-flex h-7 items-center rounded-md border border-slate-200 bg-slate-50 px-2 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  SP tương tự · <AmazonAsinLink asin={run.currentSeedAsin} amazon={!isEtsy} />
                </span>
              ) : run.status !== "done" && run.queries[run.index] ? (
                <span className="inline-flex h-7 items-center rounded-md border border-slate-200 bg-slate-50 px-2 text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  {run.queries[run.index]} · trang {run.page}{run.maxSearchPages ? `/${run.maxSearchPages}` : ""}
                </span>
              ) : null}
              {run.reason ? <span className="font-medium text-amber-700 dark:text-amber-300">{run.reason}</span> : null}
            </div>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {run && (run.status === "paused" ? (
            <button className={CRAWLER_BTN_PRIMARY} disabled={!canResume} type="button"
              onClick={() => { if (canResume && machine) void act(() => update("resume", [], machine.id, lanes.length > 1 && lane ? lane.runner : undefined)); }}>
              {machine ? "Tiếp tục trên " + machine.name : "Tiếp tục lượt tìm"}
            </button>
          ) : run.status !== "done" ? (
            <button type="button" className={CRAWLER_BTN_SECONDARY} disabled={busy} onClick={() => void act(() => update("stop"))}>Dừng tìm</button>
          ) : null)}
          <button type="button" disabled={busy || !run} className={CRAWLER_BTN_DANGER} onClick={handleDeleteRun}>Xóa lượt tìm</button>
        </div>
      </div>
      {run && <>
        {run.status === "running" && run.waitingCaptcha && (
          <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
            Amazon đang yêu cầu xác minh CAPTCHA trên cửa sổ trình duyệt máy Windows (hệ thống chờ tối đa 3 phút). Giải xong hệ thống sẽ tự chạy tiếp.
          </p>
        )}
        {!run.screening && <p className="text-xs text-slate-500 dark:text-slate-400">Lượt cũ chưa được lọc theo độ phù hợp.</p>}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Bộ lọc nhóm kết quả">
            {(Object.keys(groups) as (keyof typeof groups)[]).map(g => (
              <button type="button" key={g} aria-pressed={group === g} className={group === g ? CRAWLER_BTN_ACTIVE : CRAWLER_BTN_SECONDARY} onClick={() => {setGroup(g); setLimit(84);}}>
                {g === "missing" && run.screening ? "Phù hợp · Chưa có trên Shopify" : groups[g]} ({rows.filter(r => resultGroup(r) === g).length})
              </button>
            ))}
          </div>
          {group === "missing" && (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Thao tác hàng loạt">
              <button type="button" className={CRAWLER_BTN_SECONDARY} disabled={busy || !visible.length} onClick={() => handleToggleSelection(visible.map(r => r.asin), true)}>Chọn tất cả</button>
              <button type="button" className={CRAWLER_BTN_SECONDARY} disabled={busy || !selected.length} onClick={() => handleToggleSelection(selected, false)}>Bỏ chọn</button>
              <button type="button" className={CRAWLER_BTN_SECONDARY} disabled={busy || !selected.length} onClick={() => void act(() => handleExport(false))}>Sao chép ({selected.length})</button>
              <button type="button" className={CRAWLER_BTN_PRIMARY} disabled={busy || !onTransfer || !selected.length || selected.length > 200}
                title="Chuyển tối đa 200 sản phẩm sang tab cào để kiểm tra trước khi chạy"
                onClick={() => onTransfer?.(selected)}>Chuyển sang cào ({selected.length})</button>
              <button type="button" className={CRAWLER_BTN_SECONDARY} disabled={busy || !selected.length} onClick={() => void act(() => handleExport(true))}>Tải TXT</button>
              <button type="button" className={CRAWLER_BTN_SECONDARY} disabled={busy || !selected.length} onClick={() => void act(() => update("dismissed", selected))}>Đánh dấu bỏ qua</button>
              <button
                type="button"
                className={CRAWLER_BTN_SECONDARY}
                disabled={busy || !selected.length || !canUseMachine || !supportsSimilar}
                title={supportsSimilar ? "Mở rộng sản phẩm tương tự từ các sản phẩm đã chọn" : "Cập nhật Windows Agent để mở rộng sản phẩm tương tự"}
                onClick={handleExpandSelected}
              >
                Mở rộng tương tự ({selected.length})
              </button>
              {selected.length > 0 && <button type="button" className={CRAWLER_BTN_DANGER} disabled={busy} onClick={() => handleRemoveResults(selected)}>Xóa đã chọn ({selected.length})</button>}
            </div>
          )}
        </div>
        {visible.length === 0 && <p className="text-sm text-slate-500 dark:text-slate-400">Chưa có sản phẩm trong nhóm này.</p>}
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7">{visible.slice(0, limit).map(row => {
          const originNote = row.foundVia === "similar" && row.seedAsin ? `SP tương tự từ $<AmazonAsinLink asin={row.seedAsin} amazon={!isEtsy} />` : "";
          const tooltip = isEtsy
            ? [
                row.title,
                [row.priceUsd != null && "$" + row.priceUsd.toFixed(2),
                  row.personalizable ? "Có cá nhân hóa" : "Chưa thấy cá nhân hóa"].filter(Boolean).join(" · "),
                row.collection, originNote, row.reason,
                row.activity && row.activity !== "available" && "FFP · " + row.activity,
                row.shopify && "Shopify · " + row.shopify.status,
              ].filter(Boolean).join("\n")
            : [row.title, originNote, row.reason].filter(Boolean).join(" — ");
          const listingUrl = (isEtsy ? "https://www.etsy.com/listing/" : "https://www.amazon.com/dp/") + row.asin;
          const isSelected = group === "missing" && row.decision === "selected";
          const imageContent = row.image.startsWith("https://")
            ? <img src={row.image} alt={row.asin} loading="lazy" referrerPolicy="no-referrer" className="h-full w-full object-contain" />
            : <span className="text-xs text-slate-500 dark:text-slate-400">Không có ảnh</span>;
          return <li
            key={row.asin}
            title={tooltip}
            className={
              "group relative flex flex-col gap-2 rounded-lg border p-2 transition "
              + (isSelected
                ? "border-blue-600 bg-blue-50/70 ring-2 ring-blue-600/20 dark:border-blue-400 dark:bg-blue-950/30"
                : "border-slate-200 bg-slate-50/60 hover:border-slate-300 dark:border-slate-700 dark:bg-slate-800/40")
            }
          >
            <button
              type="button"
              disabled={busy}
              aria-label={"Xóa " + idLabel + " " + row.asin}
              title={"Xóa " + idLabel}
              className="absolute right-1.5 top-1.5 z-10 flex h-7 w-7 items-center justify-center rounded-full border border-slate-300 bg-white/95 text-sm font-medium text-slate-700 shadow-xs transition-colors hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-900/95 dark:text-slate-200 dark:hover:text-rose-300"
              onClick={() => handleRemoveResults([row.asin], true)}
            >
              ×
            </button>
            {group === "missing" ? (
              <button
                type="button"
                disabled={busy}
                aria-pressed={isSelected}
                aria-label={(isSelected ? "Bỏ chọn ảnh " : "Chọn ảnh ") + row.asin}
                className="flex aspect-square w-full cursor-pointer items-center justify-center overflow-hidden rounded bg-white p-1.5 dark:bg-slate-900"
                onClick={() => handleToggleSelection([row.asin], !isSelected)}
              >
                {imageContent}
              </button>
            ) : (
              <a
                href={listingUrl}
                target="_blank"
                rel="noreferrer"
                className="flex aspect-square w-full items-center justify-center overflow-hidden rounded bg-white p-1.5 dark:bg-slate-900"
              >
                {imageContent}
              </a>
            )}
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <div className="flex min-w-0 items-center gap-2.5">
                {group === "missing" && (
                  <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center">
                    <input
                      type="checkbox"
                      disabled={busy}
                      aria-label={"Chọn " + row.asin}
                      checked={isSelected}
                      className="m-0 h-4 w-4 cursor-pointer accent-blue-600"
                      onChange={e => handleToggleSelection([row.asin], e.target.checked)}
                    />
                  </span>
                )}
                <div className="min-w-0">
                  <a
                    href={listingUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex max-w-full items-center truncate font-mono text-xs font-medium leading-none text-blue-700 hover:underline dark:text-blue-300"
                  >
                    {row.asin} ↗
                  </a>
                  {row.foundVia === "similar" && row.seedAsin && (
                    <p className="truncate font-mono text-[11px] leading-tight text-slate-500 dark:text-slate-400">
                      ≈ <AmazonAsinLink asin={row.seedAsin} amazon={!isEtsy} />
                    </p>
                  )}
                </div>
              </div>
              {isEtsy && row.shopify && (
                <a href={row.shopify.adminUrl} target="_blank" rel="noreferrer"
                  aria-label={"Mở Shopify " + row.asin}
                  className="shrink-0 text-xs text-blue-700 hover:underline dark:text-blue-300">Shopify ↗</a>
              )}
              {group === "review" && <button
                type="button"
                disabled={busy}
                aria-label={"Chuyển " + row.asin + " sang Phù hợp"}
                title="Chuyển sang Phù hợp · Chưa có trên Shopify"
                className={CRAWLER_BTN_SECONDARY}
                onClick={() => handleApproveReview(row.asin)}
              >
                Phù hợp
              </button>}
            </div>
          </li>;
        })}</ul>
        {visible.length > limit && <button type="button" className={CRAWLER_BTN_SECONDARY} onClick={() => setLimit(n => n + 84)}>Xem thêm</button>}
      </>}
    </section>}
  </div>;
}
