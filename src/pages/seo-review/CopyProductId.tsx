import { useEffect, useState } from "react";

import { AppIcon } from "../../shared/components/AppIcon";

type Props = { gid: string } | { gids: readonly string[] } | { asin: string } | { listingId: string };

export function shopifyProductIds(gids: readonly string[]): string {
  const ids = new Set<string>();
  for (const gid of gids) {
    const id = /^(?:gid:\/\/shopify\/Product\/)?(\d+)$/.exec(gid)?.[1];
    if (!id) return "";
    ids.add(id);
  }
  return [...ids].join("\n");
}

export function CopyProductId(props: Props): React.JSX.Element | null {
  const bulk = "gids" in props;
  const source = "asin" in props;
  const value = "listingId" in props ? props.listingId : source ? props.asin : shopifyProductIds(bulk ? props.gids : [props.gid]);
  const label = "listingId" in props ? "Listing ID" : source ? "ASIN" : "ID Shopify";
  const action = "Sao chép " + label + (bulk ? " đã chọn" : " " + value);
  const [feedback, setFeedback] = useState<{ value: string; copied: boolean }>();
  const current = feedback?.value === value ? feedback : undefined;

  useEffect(() => {
    if (!feedback?.copied) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 1800);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  async function handleCopy(event: React.MouseEvent<HTMLButtonElement>) {
    event.stopPropagation();
    try {
      await navigator.clipboard.writeText(value);
      setFeedback({ value, copied: true });
    } catch {
      setFeedback({ value, copied: false });
    }
  }

  if (!value) return null;
  return (
    <span className="inline-flex max-w-full flex-wrap items-center gap-1 align-middle">
      <button type="button" aria-label={action} title={current?.copied ? "Đã sao chép" : action}
        onClick={handleCopy} onKeyDown={(event) => event.stopPropagation()}
        className={"inline-flex min-h-6 items-center gap-1 rounded-md px-1 text-xs hover:bg-slate-100 focus-visible:outline-blue-600 dark:hover:bg-slate-800 " +
          (current?.copied ? "text-emerald-700 dark:text-emerald-400" : "text-slate-600 hover:text-blue-700 dark:text-slate-300")}>
        {"gid" in props && <span className="font-mono">#{value}</span>}
        <AppIcon name={current?.copied ? "check" : "copy"} className="size-3.5" />
        {bulk && (current?.copied ? "Đã sao chép" : "Sao chép ID Shopify")}
      </button>
      {current?.copied && <span className="sr-only" role="status">Đã sao chép {label}</span>}
      {current?.copied === false && <span role="alert" className="grid max-w-full gap-1 text-xs text-amber-800 dark:text-amber-300">
        Sao chép thủ công bằng Ctrl+C
        <textarea readOnly aria-label={label + " để sao chép"} value={value} rows={bulk ? 3 : 1}
          onFocus={(event) => event.target.select()} onClick={(event) => event.stopPropagation()}
          className="w-40 max-w-full rounded border bg-transparent px-1 font-mono" />
      </span>}
    </span>
  );
}
