import { useEffect, useState } from "react";

import type { CustomGptClient } from "../service";
import type { AgentAccessPage, AgentRunPage } from "../types";

import {
  CODEX_TOKEN_ENV_VAR,
  createAgentPrompt,
  createAntigravityDirectMcpCommands,
  createAntigravityMcpConfigJson,
  createCodexDirectMcpCommands,
  createCodexEnvSetupSnippet,
  getDirectMcpEndpoints,
} from "./agent-prompt";
import { WorkerMetricsPanel } from "./WorkerMetricsPanel";

const BUTTON = "rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-sm text-blue-700 dark:text-blue-300 hover:bg-slate-50 dark:hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-blue-300 dark:focus-visible:outline-blue-400 disabled:opacity-40";
const PRIMARY = "rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-40";
const INPUT = "rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-slate-900 dark:text-slate-100";
const CODE_BLOCK = "overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-900 p-3 font-mono text-xs leading-relaxed text-slate-100";
const VIEWS = [{ id: "connect", label: "Kết nối máy" }, { id: "runs", label: "Phiên chạy" }, { id: "metrics", label: "Hoạt động" }] as const;
const RUN_LABELS: Readonly<Record<string, string>> = { RUNNING: "Đang chạy", PARTIAL: "Tạm dừng", COMPLETED: "Hoàn thành" };

export function AgentAccessPanel({ client, storeId }: { readonly client: CustomGptClient; readonly storeId: string }): React.JSX.Element {
  const [view, setView] = useState<"connect" | "runs" | "metrics">("connect");
  const [clientTab, setClientTab] = useState<"codex" | "antigravity">("codex");
  const [shouldIncludePerformance, setShouldIncludePerformance] = useState(false);
  const [access, setAccess] = useState<AgentAccessPage | null>(null);
  const [runs, setRuns] = useState<AgentRunPage | null>(null);
  const [offset, setOffset] = useState(0);
  const [runOffset, setRunOffset] = useState(0);
  const [workerId, setWorkerId] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [isBusy, setIsBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [target, setTarget] = useState(1);
  const [isSetupOpen, setIsSetupOpen] = useState(false);

  const origin = typeof window !== "undefined" ? window.location.origin : "https://ffp.b6-team.com";
  const endpoints = getDirectMcpEndpoints(origin);
  const startPrompt = createAgentPrompt({ storeId, target });
  const codexCommands = createCodexDirectMcpCommands({ origin, includePerformance: shouldIncludePerformance });
  const codexWinEnvMasked = createCodexEnvSetupSnippet({ platform: "windows" });
  const codexPosixEnvMasked = createCodexEnvSetupSnippet({ platform: "posix" });
  const agyCommandsMasked = createAntigravityDirectMcpCommands({ origin, includePerformance: shouldIncludePerformance });
  const agyJsonMasked = createAntigravityMcpConfigJson({ origin, includePerformance: shouldIncludePerformance });

  async function handleCopy(value: string, message: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(message);
    } catch {
      setError("Không sao chép được. Kiểm tra quyền clipboard rồi thử lại.");
    }
  }

  async function handleCopyPrompt(runId?: string): Promise<void> {
    const prompt = runId ? createAgentPrompt({ storeId, target, runId }) : startPrompt;
    if (!prompt) return;
    await handleCopy(prompt, "Đã sao chép yêu cầu. Dán trực tiếp vào Codex hoặc Antigravity đã kết nối MCP.");
  }

  useEffect(() => {
    let cancelled = false;
    setAccess(null);
    setRuns(null);
    setError("");
    if (view === "connect") {
      void client.agentAccess(storeId, offset)
        .then(next => { if (!cancelled) setAccess(next); })
        .catch(() => { if (!cancelled) setError("Không tải được danh sách máy. Kiểm tra đăng nhập quản trị rồi thử lại."); });
    } else if (view === "runs") {
      void Promise.all([client.agentAccess(storeId, 0), client.agentRuns(storeId, runOffset)])
        .then(([nextAccess, nextRuns]) => { if (!cancelled) { setAccess(nextAccess); setRuns(nextRuns); } })
        .catch(() => { if (!cancelled) setError("Không tải được phiên chạy. Bấm Làm mới để thử lại."); });
    }
    return () => { cancelled = true; };
  }, [client, storeId, view, offset, runOffset, refresh]);

  async function handleCreate(): Promise<void> {
    setIsBusy(true);
    setError("");
    setToken(null);
    setNotice("");
    try {
      const issued = await client.createAgentToken(storeId, workerId.trim());
      setToken(issued.token);
      setRefresh(value => value + 1);
    } catch {
      setError("Không tạo được token. Kiểm tra tên máy và quyền quản trị.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleRevoke(tokenId: string): Promise<void> {
    if (!window.confirm("Thu hồi token sẽ ngắt quyền truy cập và công việc đang giữ của máy này. Tiếp tục?")) return;
    setIsBusy(true);
    setError("");
    setToken(null);
    try {
      await client.revokeAgentToken(storeId, tokenId);
      setRefresh(value => value + 1);
      setNotice("Đã thu hồi token.");
    } catch {
      setError("Chưa thu hồi được token. Vui lòng thử lại.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleDelete(tokenId: string): Promise<void> {
    if (!window.confirm("Xóa token đã thu hồi khỏi danh sách? Lịch sử job và phiên chạy vẫn được giữ.")) return;
    setIsBusy(true);
    setError("");
    setToken(null);
    try {
      await client.deleteAgentToken(storeId, tokenId);
      setRefresh(value => value + 1);
      setNotice("Đã xóa token khỏi danh sách.");
    } catch {
      setError("Chỉ xóa được token đã thu hồi. Làm mới rồi thử lại.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleToggleClaims(enabled: boolean, allStores = false): Promise<void> {
    setIsBusy(true);
    setError("");
    setNotice("");
    try {
      if (enabled) {
        await client.enableClaims(storeId, allStores);
        setNotice(allStores ? "Đã bật nhận việc cho tất cả store." : `Đã bật nhận việc cho store ${storeId}.`);
      } else {
        await client.disableClaims(storeId, allStores);
        setNotice(allStores ? "Đã tắt nhận việc cho tất cả store." : `Đã tắt nhận việc cho store ${storeId}.`);
      }
      setRefresh(value => value + 1);
    } catch {
      setError("Không thể cập nhật trạng thái nhận việc. Kiểm tra quyền quản trị và thử lại.");
    } finally {
      setIsBusy(false);
    }
  }

  return (
    <section className="space-y-5 pt-5" aria-label="Agent Access">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-semibold text-slate-900 dark:text-slate-100">Máy xử lý SEO (Zero-Install Direct MCP)</h2>
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
            {storeId} · Kết nối Streamable HTTP trực tiếp từ Codex &amp; Antigravity · xử lý SEO + đánh giá GSC. Không tự duyệt hoặc đồng bộ Shopify.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {access && access.claimsEnabled && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-700" />
              Đang nhận việc
            </span>
          )}
          {view !== "metrics" && (
            <button type="button" className={BUTTON} disabled={isBusy} onClick={() => setRefresh(value => value + 1)}>
              Làm mới
            </button>
          )}
        </div>
      </div>

      <nav aria-label="Quản lý máy SEO" className="flex flex-wrap gap-2 border-b border-slate-200 dark:border-slate-700 pb-4">
        {VIEWS.map(entry => (
          <button
            key={entry.id}
            type="button"
            aria-pressed={view === entry.id}
            className={view === entry.id ? PRIMARY : BUTTON}
            onClick={() => { setView(entry.id); setNotice(""); setError(""); }}
          >
            {entry.label}
          </button>
        ))}
      </nav>

      {error && <p role="alert" className="rounded-lg bg-rose-50 dark:bg-rose-950/60 p-3 text-sm text-rose-700 dark:text-rose-300">{error}</p>}
      {notice && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{notice}</p>}
      {view !== "metrics" && !access && !error && <p role="status" className="text-sm text-slate-600 dark:text-slate-400">Đang tải…</p>}

      {access && !access.claimsEnabled && view !== "metrics" && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 p-3 text-sm text-amber-700 dark:text-amber-300">
          <span>Store chưa bật nhận việc. Bạn có thể bật để Codex / Antigravity nhận việc xử lý SEO.</span>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={PRIMARY} disabled={isBusy} onClick={() => void handleToggleClaims(true, false)}>
              {isBusy ? "Đang xử lý…" : "Bật nhận việc cho store này"}
            </button>
            <button type="button" className={BUTTON} disabled={isBusy} onClick={() => void handleToggleClaims(true, true)}>
              {isBusy ? "Đang xử lý…" : "Bật cho tất cả store"}
            </button>
          </div>
        </div>
      )}

      {view === "connect" && access && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-semibold">Máy và quyền truy cập</h3>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                Không cần cài Python, Agent Pack hay SKILL.md · Mỗi máy dùng 1 Bearer Token riêng · Hiệu lực cho mọi store cho tới khi bị thu hồi.
              </p>
            </div>
            {access.total > 0 && (
              <button
                type="button"
                className={isSetupOpen ? BUTTON : PRIMARY}
                aria-expanded={isSetupOpen}
                onClick={() => setIsSetupOpen(value => !value)}
              >
                {isSetupOpen ? "Đóng hướng dẫn kết nối" : "+ Kết nối máy mới"}
              </button>
            )}
          </div>

          {(isSetupOpen || access.total === 0) && (
            <div className="space-y-5 rounded-lg border border-blue-200 dark:border-blue-800 bg-slate-50 dark:bg-slate-800 p-4">
              <div className="grid gap-5 lg:grid-cols-3">
                <form className="space-y-3" onSubmit={event => { event.preventDefault(); void handleCreate(); }}>
                  <h4 className="font-semibold text-blue-700 dark:text-blue-300">1. Tạo Bearer Token cho máy</h4>
                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Đặt tên riêng cho từng máy hoặc phiên chạy độc lập. Không dùng chung một token cho hai máy chạy song song.
                  </p>
                  <label className="grid gap-2 text-sm">
                    Tên máy
                    <input
                      className={`${INPUT} w-full`}
                      value={workerId}
                      onChange={event => setWorkerId(event.target.value)}
                      maxLength={100}
                      required
                      placeholder="Ví dụ: minh-macbook"
                    />
                  </label>
                  <button type="submit" className={PRIMARY} disabled={isBusy || !workerId.trim()}>
                    {isBusy ? "Đang xử lý…" : "Tạo Bearer Token"}
                  </button>
                </form>

                <div className="space-y-3 lg:col-span-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="font-semibold text-blue-700 dark:text-blue-300">2. Kết nối trực tiếp MCP Server</h4>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        aria-pressed={clientTab === "codex"}
                        className={clientTab === "codex" ? PRIMARY : BUTTON}
                        onClick={() => setClientTab("codex")}
                      >
                        Codex
                      </button>
                      <button
                        type="button"
                        aria-pressed={clientTab === "antigravity"}
                        className={clientTab === "antigravity" ? PRIMARY : BUTTON}
                        onClick={() => setClientTab("antigravity")}
                      >
                        Antigravity
                      </button>
                    </div>
                  </div>

                  <div className="grid gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span><strong>SEO Queue URL:</strong> <code>{endpoints.queueUrl}</code></span>
                      <button type="button" className={BUTTON} onClick={() => void handleCopy(endpoints.queueUrl, "Đã sao chép URL MCP SEO Queue.")}>
                        Sao chép URL Queue
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span><strong>GSC Performance URL:</strong> <code>{endpoints.performanceUrl}</code></span>
                      <button type="button" className={BUTTON} onClick={() => void handleCopy(endpoints.performanceUrl, "Đã sao chép URL MCP GSC Performance.")}>
                        Sao chép URL GSC
                      </button>
                    </div>
                    <label className="mt-1 inline-flex items-center gap-2 text-slate-700 dark:text-slate-300">
                      <input
                        type="checkbox"
                        checked={shouldIncludePerformance}
                        onChange={event => setShouldIncludePerformance(event.target.checked)}
                      />
                      Kèm thêm cấu hình kênh kiểm toán GSC (`ffp_seo_performance`)
                    </label>
                  </div>

                  {clientTab === "codex" ? (
                    <div className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
                      <p>
                        <strong>Bước A:</strong> Lưu biến môi trường <code>{CODEX_TOKEN_ENV_VAR}</code> trên máy cá nhân (không lưu token vào file trong Git repo), sau đó mở lại terminal/Codex:
                      </p>
                      <pre className={CODE_BLOCK}>{`# Windows (PowerShell / CMD):\n${codexWinEnvMasked}\n\n# macOS / Linux (~/.zshrc hoặc ~/.bashrc):\n${codexPosixEnvMasked}`}</pre>
                      <div className="flex flex-wrap gap-2">
                        {token && (
                          <>
                            <button
                              type="button"
                              className={PRIMARY}
                              onClick={() => void handleCopy(createCodexEnvSetupSnippet({ platform: "windows", tokenValue: token }), "Đã sao chép lệnh setx kèm Token vừa tạo cho Windows.")}
                            >
                              Sao chép lệnh Windows kèm Token vừa tạo
                            </button>
                            <button
                              type="button"
                              className={BUTTON}
                              onClick={() => void handleCopy(createCodexEnvSetupSnippet({ platform: "posix", tokenValue: token }), "Đã sao chép lệnh export kèm Token vừa tạo cho macOS/Linux.")}
                            >
                              Sao chép lệnh macOS/Linux kèm Token vừa tạo
                            </button>
                          </>
                        )}
                      </div>
                      <p><strong>Bước B:</strong> Đăng ký Streamable HTTP MCP vào Codex:</p>
                      <pre className={CODE_BLOCK}>{codexCommands}</pre>
                      <button
                        type="button"
                        className={BUTTON}
                        onClick={() => void handleCopy(codexCommands, "Đã sao chép câu lệnh codex mcp add.")}
                      >
                        Sao chép lệnh codex mcp add
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
                      <p>
                        <strong>Cách 1 (Antigravity CLI):</strong> Chạy lệnh sau trong terminal (hoặc dùng Cách 2 cho giao diện IDE):
                      </p>
                      <pre className={CODE_BLOCK}>{agyCommandsMasked}</pre>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          className={BUTTON}
                          onClick={() => void handleCopy(agyCommandsMasked, "Đã sao chép lệnh mẫu agy mcp add.")}
                        >
                          Sao chép lệnh mẫu agy mcp add
                        </button>
                        {token && (
                          <button
                            type="button"
                            className={PRIMARY}
                            onClick={() => void handleCopy(createAntigravityDirectMcpCommands({ origin, tokenValue: token, includePerformance: shouldIncludePerformance }), "Đã sao chép lệnh agy mcp add kèm Token vừa tạo.")}
                          >
                            Sao chép lệnh agy kèm Token vừa tạo
                          </button>
                        )}
                      </div>
                      <p>
                        <strong>Cách 2 (Antigravity IDE / Desktop):</strong> Mở <strong>MCP Servers → View raw config</strong> (file <code>~/.gemini/config/mcp_config.json</code> ngoài Git repo) và thêm:
                      </p>
                      <pre className={CODE_BLOCK}>{agyJsonMasked}</pre>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          className={BUTTON}
                          onClick={() => void handleCopy(agyJsonMasked, "Đã sao chép cấu hình mẫu mcp_config.json.")}
                        >
                          Sao chép JSON mẫu
                        </button>
                        {token && (
                          <button
                            type="button"
                            className={PRIMARY}
                            onClick={() => void handleCopy(createAntigravityMcpConfigJson({ origin, tokenValue: token, includePerformance: shouldIncludePerformance }), "Đã sao chép mcp_config.json kèm Token vừa tạo.")}
                          >
                            Sao chép JSON kèm Token vừa tạo
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  <p className="text-xs text-slate-600 dark:text-slate-400">
                    Kết nối xong? Sang tab{" "}
                    <button type="button" className="text-blue-700 dark:text-blue-300 underline" onClick={() => setView("runs")}>
                      Phiên chạy
                    </button>{" "}
                    để sao chép prompt giao việc. Tuyệt đối không dán Bearer Token vào cửa sổ chat hay commit vào Git.
                  </p>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {token && (
        <div className="space-y-3 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 p-4">
          <p className="text-sm text-amber-700 dark:text-amber-300">
            Bearer Token chỉ hiển thị một lần duy nhất. Hãy sao chép hoặc dùng nút sao chép lệnh kết nối ở trên, không dán token vào cửa sổ chat với AI.
          </p>
          <code className="block break-all select-all text-sm">{token}</code>
          <div className="flex gap-2">
            <button
              type="button"
              className={PRIMARY}
              onClick={() => void handleCopy(token, "Đã sao chép Bearer Token.")}
            >
              Sao chép Bearer Token
            </button>
            <button type="button" className={BUTTON} onClick={() => setToken(null)}>
              Ẩn token
            </button>
          </div>
        </div>
      )}

      {view === "connect" && access && (
        <>
          {access.tokens.length === 0 ? (
            <p className="py-5 text-center text-sm text-slate-600 dark:text-slate-400">
              Chưa có máy nào được cấp token. Bắt đầu bằng bước “1. Tạo Bearer Token cho máy” ở trên.
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-700">
              <table className="w-full min-w-[760px] text-left text-sm">
                <thead className="bg-slate-50 dark:bg-slate-800 text-xs uppercase text-slate-600 dark:text-slate-400">
                  <tr>
                    <th className="px-4 py-3">Máy</th>
                    <th className="px-4 py-3">Trạng thái</th>
                    <th className="px-4 py-3">Phạm vi</th>
                    <th className="px-4 py-3">Thời hạn</th>
                    <th className="px-4 py-3 text-right">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-700">
                  {access.tokens.map(entry => {
                    const isExpired = !entry.isPermanent && entry.expiresAt !== null && entry.expiresAt <= Date.now();
                    const isRevoked = entry.revokedAt !== null;
                    const status = isRevoked
                      ? "Đã thu hồi"
                      : isExpired
                        ? "Token hết hạn"
                        : entry.jobId
                          ? "Đang giữ công việc"
                          : entry.lastSeenAt
                            ? "Đã kết nối"
                            : "Chưa kết nối";
                    return (
                      <tr key={entry.id} className="bg-slate-50 dark:bg-slate-800 align-top hover:bg-slate-50 dark:hover:bg-slate-700">
                        <td className="px-4 py-3">
                          <p className="font-semibold text-slate-900 dark:text-slate-100">{entry.workerId}</p>
                          <details className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                            <summary className="cursor-pointer">Chi tiết</summary>
                            <p className="mt-2 max-w-sm break-words">
                              Store: {entry.allStores ? "Tất cả store" : (entry.storeIds ?? [storeId]).join(", ")}
                            </p>
                            <p>Hoạt động cuối: {entry.lastSeenAt ? new Date(entry.lastSeenAt).toLocaleString() : "Chưa có"}</p>
                            <p className="break-all">Job: {entry.jobId ?? "Không có"}</p>
                          </details>
                        </td>
                        <td className={`px-4 py-3 ${isRevoked || isExpired ? "text-slate-600 dark:text-slate-400" : "text-blue-700 dark:text-blue-300"}`}>
                          {status}
                        </td>
                        <td className="px-4 py-3 text-slate-700 dark:text-slate-300">
                          {entry.allStores ? "Tất cả store" : `${(entry.storeIds ?? [storeId]).length} store`}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-slate-600 dark:text-slate-400">
                          {entry.isPermanent ? "Vĩnh viễn" : entry.expiresAt === null ? "—" : new Date(entry.expiresAt).toLocaleString()}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {isRevoked ? (
                            <button
                              type="button"
                              className="rounded-lg border border-rose-200 dark:border-rose-800 px-3 py-1.5 text-xs text-rose-700 dark:text-rose-300 hover:bg-rose-50 dark:hover:bg-rose-950/80 disabled:opacity-40"
                              disabled={isBusy}
                              onClick={() => void handleDelete(entry.id)}
                            >
                              Xóa
                            </button>
                          ) : (
                            <button type="button" className={BUTTON} disabled={isBusy} onClick={() => void handleRevoke(entry.id)}>
                              Thu hồi
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-slate-600 dark:text-slate-400">
            <span>{access.total} token · Trang {offset / 50 + 1}</span>
            <div className="flex gap-2">
              <button type="button" className={BUTTON} disabled={offset === 0} onClick={() => setOffset(value => Math.max(0, value - 50))}>
                Trước
              </button>
              <button type="button" className={BUTTON} disabled={access.nextOffset === null} onClick={() => setOffset(access.nextOffset ?? offset)}>
                Sau
              </button>
            </div>
          </div>
        </>
      )}

      {view === "runs" && access && (
        <>
          <div className="space-y-3 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 p-4">
            <h3 className="font-semibold">Giao việc cho Codex / Antigravity</h3>
            <div className="flex flex-wrap items-end gap-3">
              <label className="grid gap-2 text-sm">
                Số sản phẩm
                <input
                  type="number"
                  min={1}
                  step={1}
                  className={`${INPUT} w-28`}
                  value={target}
                  onChange={event => setTarget(Number(event.target.value))}
                />
              </label>
              <button type="button" className={PRIMARY} disabled={!access.claimsEnabled || !startPrompt} onClick={() => void handleCopyPrompt()}>
                Sao chép yêu cầu
              </button>
            </div>
            <label className="grid gap-2 text-sm text-slate-700 dark:text-slate-300">
              Prompt giao việc (không cần cài Skill cục bộ)
              <textarea
                readOnly
                value={startPrompt}
                rows={8}
                className={`${INPUT} w-full resize-y leading-relaxed`}
                placeholder="Nhập số sản phẩm nguyên dương để xem prompt."
              />
            </label>
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Dán vào Codex hoặc Antigravity đã kết nối MCP để bắt đầu. Toàn bộ quy tắc và workflow được tải trực tiếp từ Server.
            </p>
          </div>
          {runs && (
            <>
              <h3 className="font-semibold">Lịch sử · {runs.total} phiên</h3>
              {runs.runs.length === 0 && <p className="py-5 text-center text-sm text-slate-600 dark:text-slate-400">Chưa có phiên chạy trên trang này.</p>}
              {runs.runs.map(run => (
                <article key={run.id} className="space-y-3 rounded-lg border border-slate-200 dark:border-slate-700 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <h4 className="break-all font-semibold">{run.workerId}</h4>
                    <span className={run.state === "COMPLETED" ? "text-sm text-emerald-700 dark:text-emerald-300" : "text-sm text-blue-700 dark:text-blue-300"}>
                      {RUN_LABELS[run.state] ?? run.state}
                    </span>
                  </div>
                  <p className="text-lg font-semibold">
                    {run.successful} / {run.target} <span className="text-sm font-normal text-slate-600 dark:text-slate-400">bản chờ duyệt</span>
                  </p>
                  {run.state === "PARTIAL" && (
                    <button type="button" className={BUTTON} disabled={!access.claimsEnabled} onClick={() => void handleCopyPrompt(run.id)}>
                      Sao chép yêu cầu tiếp tục · còn {Math.max(0, run.target - run.successful)}
                    </button>
                  )}
                  <details className="text-sm text-slate-600 dark:text-slate-400">
                    <summary className="cursor-pointer">Chi tiết phiên</summary>
                    <p className="mt-2 break-all">ID: {run.id}</p>
                    <p>Lý do dừng: {run.stopReason ?? "—"}</p>
                    <p>Tiếp tục trên máy {run.workerId}.</p>
                  </details>
                </article>
              ))}
              <div className="flex items-center justify-between text-sm text-slate-600 dark:text-slate-400">
                <span>Trang {runOffset / 50 + 1}</span>
                <div className="flex gap-2">
                  <button type="button" className={BUTTON} disabled={runOffset === 0} onClick={() => setRunOffset(value => Math.max(0, value - 50))}>
                    Trước
                  </button>
                  <button type="button" className={BUTTON} disabled={runs.nextOffset === null} onClick={() => setRunOffset(runs.nextOffset ?? runOffset)}>
                    Sau
                  </button>
                </div>
              </div>
            </>
          )}
        </>
      )}

      {view === "metrics" && <WorkerMetricsPanel client={client} storeId={storeId} />}
    </section>
  );
}
