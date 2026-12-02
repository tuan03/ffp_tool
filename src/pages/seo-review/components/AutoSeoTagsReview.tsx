import type { AutoSeoTagReview } from "../../../shared/product-search-tags";

export function AutoSeoTagsReview({ review }: { readonly review: AutoSeoTagReview }): React.JSX.Element {
  const intents = [...new Map(review.searchIntents.map(intent => [intent.tag.toLowerCase(), intent])).values()];
  return <section aria-label="Tag tìm kiếm" className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
    <h4 className="font-semibold">Tag tìm kiếm</h4>
    <div><p className="text-xs font-medium text-slate-500">Hiện tại</p><p className="mt-1 break-words text-sm">{review.originalTags.join(", ") || "Chưa có tag"}</p></div>
    <div><p className="text-xs font-medium text-slate-500">Sau khi duyệt sync</p><p className="mt-1 break-words text-sm">{review.tags.join(", ")}</p></div>
    {review.protectedTags.length > 0 && <p className="text-xs text-slate-500">Giữ cho collection/vận hành: {review.protectedTags.join(", ")}</p>}
    <p className="text-sm">{review.personalization.hasVisibleCustomizationEvidence ? "Ảnh có bằng chứng cá nhân hóa." : "Không tạo tag cá nhân hóa."} {review.personalization.reason}</p>
    <details className="rounded border border-slate-200 p-3 dark:border-slate-700">
      <summary className="cursor-pointer text-xs font-medium">Căn cứ của từng tag tìm kiếm</summary>
      <ul className="mt-3 space-y-2 text-sm">{intents.map(intent => <li key={intent.tag.toLowerCase()}>
        <strong>{intent.tag}</strong>: {intent.reason}<span className="ml-2 text-xs text-slate-500">Ảnh: {intent.imageIds.join(", ")}</span>
      </li>)}</ul>
    </details>
  </section>;
}
