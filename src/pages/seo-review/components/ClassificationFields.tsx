import { useEffect, useState } from "react";
import { z } from "zod";

const collectionPage = z.object({ success: z.literal(true), data: z.object({ collections: z.array(z.object({ id: z.string(), title: z.string() })),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().optional().nullable() }) }) });

export function ClassificationFields({ storeId, collectionIds, productType, reason, onChange }: {
  readonly storeId: string; readonly collectionIds: readonly string[]; readonly productType: string; readonly reason?: string;
  readonly onChange: (value: { collectionIds: readonly string[]; productType: string }) => void;
}): React.JSX.Element {
  const [collections, setCollections] = useState<readonly { id: string; title: string }[]>([]);
  const [status, setStatus] = useState("Đang tải collections…");
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const loaded: { id: string; title: string }[] = [];
        let cursor: string | undefined;
        const seen = new Set<string>();
        do {
          const response = await fetch("/api/shopify", { method: "POST", signal: controller.signal,
            headers: { "Content-Type": "application/json" }, body: JSON.stringify({ storeId, operation: "collections.list",
              payload: { limit: 250, cursor } }) });
          if (!response.ok) throw new Error("Catalog unavailable");
          const page = collectionPage.parse(await response.json()).data;
          loaded.push(...page.collections);
          cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor ?? undefined : undefined;
          if (page.pageInfo.hasNextPage && (!cursor || seen.has(cursor))) throw new Error("Incomplete catalog");
          if (cursor) seen.add(cursor);
        } while (cursor);
        if (!controller.signal.aborted) { setCollections(loaded); setStatus(loaded.length ? "Collection tự động: server kiểm tra rule và thêm tag phù hợp khi sync; rule phức tạp sẽ yêu cầu kiểm tra." : "Store chưa có collection."); }
      } catch { if (!controller.signal.aborted) setStatus("Không tải được collections. Đóng và mở lại để thử lại."); }
    })();
    return () => controller.abort();
  }, [storeId]);
  return <fieldset className="space-y-3 rounded-lg border border-cyan-600 p-3">
    <legend className="px-2 font-medium">Phân loại Shopify</legend>
    {reason && <p className="text-sm text-amber-500">{reason}</p>}
    <fieldset className="space-y-2">
      <legend className="text-sm">Collection ({collectionIds.length} đã chọn)</legend>
      <div className="max-h-48 space-y-1 overflow-y-auto rounded border border-slate-500 p-2">
        {[...collectionIds.filter(id => !collections.some(collection => collection.id === id))
          .map(id => ({ id, title: `Collection #${id.split("/").at(-1)}` })), ...collections].map(collection => {
          const isSelected = collectionIds.includes(collection.id);
          return <label key={collection.id} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={isSelected}
              onChange={event => onChange({ productType, collectionIds: event.target.checked
                ? [...collectionIds, collection.id] : collectionIds.filter(id => id !== collection.id) })} />
            {collection.title}
          </label>;
        })}
      </div>
    </fieldset>
    {status && <p role="status" className="text-sm">{status}</p>}
    <label className="block text-sm">Loại sản phẩm
      <input className="mt-1 w-full rounded border border-slate-600 bg-white dark:bg-slate-900 p-2" maxLength={255} value={productType}
        onChange={event => onChange({ collectionIds, productType: event.target.value })} />
    </label>
  </fieldset>;
}
