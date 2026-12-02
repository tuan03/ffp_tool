import type { AmazonCrawlerReviewTarget } from "../../../modules/amazon-crawler";

type CategoryReview = NonNullable<AmazonCrawlerReviewTarget["categoryMetafields"]>;

function displayValue(value: string | null, choices: CategoryReview["fields"][number]["choices"]): string {
  if (value === null) return "Chưa có";
  let values: readonly string[] = [value];
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every(entry => typeof entry === "string")) values = parsed;
  } catch { /* Scalar text values do not need JSON decoding. */ }
  return values.map(entry => choices.find(choice => choice.value === entry)?.label ?? entry).join(", ");
}

export function CategoryMetafieldsReview({ review, categoryName, reason }: {
  readonly review: CategoryReview; readonly categoryName?: string; readonly reason?: string;
}): React.JSX.Element {
  return <section aria-label="Category metafields" className="space-y-3 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
    <h4 className="font-semibold">Thuộc tính Category Shopify</h4>
    <p className="text-xs text-slate-500">{categoryName || review.categoryId}</p>
    {reason && <p className="text-sm">{reason}</p>}
    {review.fields.length === 0 ? <p>Category này không có thuộc tính do Shopify trả về.</p> :
      <div className="overflow-x-auto"><table className="w-full text-left text-xs">
        <thead><tr><th className="p-2">Thuộc tính</th><th className="p-2">Hiện tại</th><th className="p-2">Kết quả sau duyệt</th><th className="p-2">Giải thích</th></tr></thead>
        <tbody>{review.fields.map(field => <tr key={field.id} className="border-t border-slate-200 align-top dark:border-slate-700">
          <td className="p-2 font-medium">{field.name}</td>
          <td className="p-2">{displayValue(field.currentValue, field.choices)}</td>
          <td className="p-2">{field.decision === "set" ? displayValue(field.proposedValue, field.choices)
            : field.decision === "keep" ? "Giữ nguyên" : "Thiếu bằng chứng — giữ dữ liệu cũ"}
            {!field.active && <p className="mt-1 text-amber-600">Chưa kích hoạt trường trong store</p>}</td>
          <td className="p-2">{field.reason}<p className="mt-1 text-slate-500">{[...field.imageIds, ...field.variantIds].join(", ")}</p></td>
        </tr>)}</tbody>
      </table></div>}
  </section>;
}
