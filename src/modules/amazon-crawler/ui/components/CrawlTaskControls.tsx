import { AmazonAsinLink } from "../../../../shared/components/AmazonAsinLink";

import type { CrawlTaskControl } from "../../types";
import { CRAWLER_BTN_DANGER } from "../crawler-ui-tokens";

const STATE_LABELS: Record<CrawlTaskControl["state"], string> = {
  running: "Đang cào",
  requested: "Đã gửi yêu cầu dừng",
  received: "Agent đã nhận lệnh dừng",
  awaiting_agent: "Chờ agent xác nhận dừng",
  stopped: "Đã dừng",
};

export function CrawlTaskControls({ tasks, isDisabled, pendingTaskId, sourceLabel, onStop }: {
  readonly tasks: readonly CrawlTaskControl[];
  readonly isDisabled: boolean;
  readonly pendingTaskId: string | null;
  readonly sourceLabel: string;
  readonly onStop: (task: CrawlTaskControl) => void;
}) {
  if (!tasks.length) return null;
  return <ul aria-label="Trạng thái từng link" className="mt-2 max-h-36 space-y-1 overflow-y-auto text-xs">
    {tasks.map(task => <li key={task.taskId} className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <strong className="font-mono text-slate-900 dark:text-slate-100"><AmazonAsinLink asin={task.asin} amazon={sourceLabel === "ASIN"} /></strong>
      {task.agentName && <span>{task.agentName}</span>}
      <span role="status">{STATE_LABELS[task.state]}</span>
      {task.state === "running" && <button type="button"
        aria-label={`Dừng cào ${sourceLabel} ${task.asin}`}
        className={CRAWLER_BTN_DANGER}
        disabled={isDisabled || pendingTaskId !== null} onClick={() => onStop(task)}>
        {pendingTaskId === task.taskId ? "Đang gửi…" : `Dừng cào ${sourceLabel} này`}
      </button>}
    </li>)}
  </ul>;
}
