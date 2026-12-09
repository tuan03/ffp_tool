import type { GptSeoJob } from "../../types";
import type { CliAssignment } from "../../cli-queue";
import { canDeleteQueueJob, canProcessCliJob, canRetryJob, getJobIdentityLabel, getJobIssueSummary, getJobSourceTitle } from "../seo-queue-view-model";
import { QueueProductImage } from "./QueueProductImage";
import { QueueStatusBadge } from "./QueueStatusBadge";

interface QueueJobsTableProps {
  readonly jobs: readonly GptSeoJob[];
  readonly isBusy: boolean;
  readonly offset?: number;
  readonly showStatusBadge?: boolean;
  readonly canSelectJob?: (job: GptSeoJob) => boolean;
  readonly cliBlockedReason?: string;
  readonly assignments?: ReadonlyMap<string, CliAssignment>;
  readonly retryingJobIds?: ReadonlySet<string>;
  readonly deletingJobIds?: ReadonlySet<string>;
  readonly selectedJobIds?: ReadonlySet<string>;
  readonly onToggleSelection?: (jobId: string) => void;
  readonly onTogglePage?: (jobs: readonly GptSeoJob[]) => void;
  readonly onOpenJob: (jobId: string) => void;
  readonly onRetryJob: (job: GptSeoJob) => void;
  readonly onProcessJob?: (job: GptSeoJob) => void;
  readonly onDeleteJob?: (job: GptSeoJob) => void;
}

export function QueueJobsTable({
  jobs,
  isBusy,
  offset = 0,
  showStatusBadge = false,
  canSelectJob = canRetryJob,
  cliBlockedReason,
  assignments,
  retryingJobIds,
  deletingJobIds,
  selectedJobIds,
  onToggleSelection,
  onOpenJob,
  onRetryJob,
  onProcessJob,
  onDeleteJob,
}: QueueJobsTableProps): React.JSX.Element {
  return (
    <div
      role="region"
      aria-label="Danh sách sản phẩm SEO"
      className="grid grid-cols-2 gap-2.5 p-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-7"
    >
      {jobs.map((job, index) => {
        const title = getJobSourceTitle(job);
        const identity = getJobIdentityLabel(job);
        const issue = getJobIssueSummary(job);
        const assignment = assignments?.get(job.id);
        const isRetrying = retryingJobIds?.has(job.id) ?? false;
        const isDeleting = deletingJobIds?.has(job.id) ?? false;
        const isSelectable = Boolean(onToggleSelection) && !assignment && canSelectJob(job);
        const isSelected = isSelectable && (selectedJobIds?.has(job.id) ?? false);
        const canProcess = Boolean(onProcessJob) && !assignment && canProcessCliJob(job);
        const canRetry = !assignment && canRetryJob(job);
        const canDelete = Boolean(onDeleteJob) && !assignment && canDeleteQueueJob(job);
        const shouldShowStatus = showStatusBadge || job.status === "IN_PROGRESS" || job.status === "VALIDATING" || canRetry || job.status === "CANCELLED";

        return (
          <article
            key={job.id}
            className={`group relative flex flex-col overflow-hidden rounded-lg border bg-white transition dark:bg-slate-900 ${
              isSelected
                ? "border-blue-500 ring-2 ring-blue-500/30 dark:border-blue-400"
                : "border-slate-200 hover:border-slate-300 dark:border-slate-700 dark:hover:border-slate-600"
            }`}
          >
            <div className="relative aspect-square w-full bg-white">
              <button
                type="button"
                disabled={isBusy && isSelectable}
                onClick={() => {
                  if (isSelectable && onToggleSelection) onToggleSelection(job.id);
                  else onOpenJob(job.id);
                }}
                title={isSelectable ? `Chọn / bỏ chọn: ${title}` : title}
                aria-label={isSelectable ? `Chọn sản phẩm ${offset + index + 1}: ${title}` : `Xem chi tiết ${title}`}
                className="block h-full w-full cursor-pointer text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500 disabled:cursor-wait"
              >
                <QueueProductImage
                  url={job.input.images[0]?.url}
                  className="h-full w-full"
                  imageClassName="p-2 transition-transform duration-150 group-hover:scale-[1.03]"
                />
              </button>

              <div className="pointer-events-none absolute inset-x-1.5 top-1.5 flex items-start justify-between gap-1">
                <div className="pointer-events-auto flex items-center gap-1">
                  {onToggleSelection && (
                    <input
                      type="checkbox"
                      aria-label={`Chọn dòng ${offset + index + 1}: ${title}`}
                      checked={isSelected}
                      disabled={isBusy || !isSelectable}
                      onChange={() => onToggleSelection(job.id)}
                      className="h-4 w-4 cursor-pointer rounded border-slate-300 bg-white/95 text-blue-600 shadow-xs focus:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-40"
                    />
                  )}
                  <span className="rounded bg-slate-900/65 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-white backdrop-blur-[2px]">
                    #{offset + index + 1}
                  </span>
                </div>

                {canDelete && onDeleteJob && (
                  <button
                    type="button"
                    aria-label={isDeleting ? `Đang xóa ${title}` : `Xóa ${title}`}
                    title={isDeleting ? "Đang xóa…" : "Xóa ngay"}
                    disabled={isBusy || isRetrying || isDeleting}
                    aria-busy={isDeleting || undefined}
                    onClick={() => onDeleteJob(job)}
                    className="pointer-events-auto inline-flex h-6 w-6 items-center justify-center rounded-full border border-slate-200 bg-white/95 text-xs font-semibold text-slate-500 shadow-xs transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-600 dark:bg-slate-800/95 dark:text-slate-300 dark:hover:border-rose-700 dark:hover:bg-rose-950 dark:hover:text-rose-300"
                  >
                    {isDeleting ? "…" : "×"}
                  </button>
                )}
              </div>

              {(assignment || shouldShowStatus) && (
                <div className="pointer-events-none absolute inset-x-1.5 bottom-1.5 flex flex-wrap gap-1">
                  {assignment ? (
                    <span className="max-w-full truncate rounded bg-blue-600/90 px-1.5 py-0.5 text-[10px] font-medium text-white shadow-xs">
                      {assignment.phase === "running" ? `Đang xử lý · ${assignment.owner}` : `Đã giao · ${assignment.owner}`}
                    </span>
                  ) : (
                    <QueueStatusBadge status={job.status} />
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-1 flex-col justify-between gap-1.5 border-t border-slate-100 p-2 dark:border-slate-800">
              <div className="min-w-0">
                <p className="truncate text-[11px] font-medium text-slate-800 dark:text-slate-200" title={`${identity} — ${title}`}>
                  {identity}
                </p>
                {issue && (
                  <p className="mt-0.5 truncate text-[11px] text-amber-700 dark:text-amber-300" title={issue}>
                    {issue}
                  </p>
                )}
              </div>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onOpenJob(job.id)}
                  className="flex-1 rounded border border-slate-200 bg-slate-50 px-1.5 py-1 text-center text-[11px] font-medium text-slate-700 transition hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-blue-700 dark:hover:bg-blue-950/60 dark:hover:text-blue-300"
                >
                  Xem
                </button>
                {canProcess && onProcessJob && (
                  <button
                    type="button"
                    title={cliBlockedReason || "Xử lý bằng CLI"}
                    disabled={isBusy || Boolean(cliBlockedReason) || isRetrying || isDeleting}
                    onClick={() => onProcessJob(job)}
                    className="flex-1 rounded bg-blue-600 px-1.5 py-1 text-center text-[11px] font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 dark:disabled:bg-slate-800 dark:disabled:text-slate-500"
                  >
                    Xử lý
                  </button>
                )}
                {canRetry && (
                  <button
                    type="button"
                    disabled={isBusy || isRetrying || isDeleting}
                    aria-busy={isRetrying || undefined}
                    onClick={() => onRetryJob(job)}
                    className="flex-1 rounded border border-amber-200 bg-amber-50 px-1.5 py-1 text-center text-[11px] font-medium text-amber-800 transition hover:bg-amber-100 disabled:opacity-50 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300"
                  >
                    {isRetrying ? "…" : "Thử lại"}
                  </button>
                )}
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}
