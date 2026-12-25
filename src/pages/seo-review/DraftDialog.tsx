import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";

import { AppIcon } from "../../shared/components/AppIcon";

export interface DialogAction {
  title: string;
  content: ReactNode;
  submit?: string;
  danger?: boolean;
  tone?: "primary" | "danger" | "success";
  input?: "reason" | "feedback" | "rule";
  initial?: string;
  confirm?: (text: string, global: boolean) => void;
}

export function DraftDialog({ action, close }: { action: DialogAction; close: () => void }): React.JSX.Element {
  const ref = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState(action.initial ?? "");
  const [global, setGlobal] = useState(false);
  const valid = (action.input !== "reason" && action.input !== "rule") || Boolean(text.trim());
  const resolvedTone = action.tone ?? (action.danger ? "danger" : "primary");
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="draft-action-title"
      className="m-auto w-[min(94vw,680px)] max-w-full rounded-2xl bg-white text-slate-900 shadow-xl backdrop:bg-slate-950/45 dark:bg-slate-900 dark:text-white"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <form
        className="flex max-h-[85dvh] flex-col text-sm"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) {
            close();
            action.confirm?.(text.trim(), global);
          }
        }}
      >
        <header className="flex items-center justify-between gap-3 border-b border-slate-200 px-6 py-4 dark:border-slate-700">
          <h2
            id="draft-action-title"
            className={
              "text-lg font-bold " +
              (resolvedTone === "danger"
                ? "text-red-600"
                : resolvedTone === "success"
                  ? "text-emerald-700 dark:text-emerald-400"
                  : "")
            }
          >
            {action.title}
          </h2>
          <button
            type="button"
            className="rounded-md p-1 hover:bg-slate-100 dark:hover:bg-slate-800"
            aria-label="Đóng"
            onClick={close}
          >
            <AppIcon name="close" />
          </button>
        </header>
        <div className="space-y-4 overflow-auto p-6 leading-6 [overflow-wrap:anywhere]">
          {action.content}
          {action.input && (
            <label className="block">
              {action.input === "feedback"
                ? "Góp ý cho AI · Để trống nếu muốn AI đề xuất cách khác"
                : action.input === "rule"
                  ? "Quy tắc cho những lần duyệt tiếp theo"
                  : "Lý do giữ nguyên lỗi nghiêm trọng"}
              <textarea
                rows={4}
                maxLength={2000}
                className="mt-2 block w-full rounded-lg border border-slate-300 bg-transparent p-3"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
          )}
          {action.input === "rule" && (
            <label>
              <input type="checkbox" checked={global} onChange={(e) => setGlobal(e.target.checked)} /> Áp dụng cho
              mọi store
            </label>
          )}
        </div>
        <footer className="flex justify-end gap-3 border-t border-slate-200 px-6 py-4 dark:border-slate-700">
          <button type="button" className="rounded-lg border border-slate-300 px-4 py-2" onClick={close}>
            {action.submit ? "Hủy" : "Đóng"}
          </button>
          {action.submit && (
            <button
              type="submit"
              disabled={!valid}
              className={
                "rounded-lg px-4 py-2 font-semibold text-white disabled:opacity-40 " +
                (resolvedTone === "danger"
                  ? "bg-red-600 hover:bg-red-700"
                  : resolvedTone === "success"
                    ? "bg-emerald-600 hover:bg-emerald-700"
                    : "bg-blue-600 hover:bg-blue-700")
              }
            >
              {action.submit}
            </button>
          )}
        </footer>
      </form>
    </dialog>
  );
}
