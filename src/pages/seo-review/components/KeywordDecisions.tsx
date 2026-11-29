import type { SeoProductUiViewModel } from "../types";

const reasonLabels: Readonly<Record<string, string>> = {
  shared_product_attribute: "Thuộc tính phù hợp có thể dùng chung",
  similar_product_target: "Sản phẩm khác đang nhắm cụm tương tự",
  relevant: "Phù hợp với sản phẩm",
  exact_duplicate: "Lặp từ khóa trong cùng sản phẩm",
  semantic_duplicate: "Đã gộp cụm cùng nghĩa",
  semantic_drift_irrelevant: "Thiếu liên quan đến sản phẩm",
  search_intent_mismatch: "Khác nhu cầu tìm kiếm",
  category_conflict: "Sai loại sản phẩm",
  existing_url_cannibalization: "Trùng mục tiêu của sản phẩm khác",
  brand_conflict: "Xung đột thương hiệu",
  low_specificity_generic: "Cụm từ quá chung",
  scene_context_only: "Chỉ xuất hiện trong bối cảnh ảnh",
  unsupported_attribute: "Chưa có bằng chứng về thuộc tính này",
};

export function KeywordDecisions({ decisions }: { readonly decisions: SeoProductUiViewModel["keywordDecisions"] }) {
  if (!decisions?.length) return null;
  return <details className="rounded-lg border border-slate-200 p-4 dark:border-slate-700">
    <summary className="cursor-pointer text-sm font-semibold">Đối chiếu từ khóa ({decisions.length})</summary>
    <div className="mt-3 overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead><tr>{["Từ khóa", "Quy tắc cũ", "Quy tắc mới", "Lý do"].map(label =>
          <th key={label} scope="col" className="px-2 py-1">{label}</th>)}</tr></thead>
        <tbody>{decisions.map(row =>
          <tr key={row.keyword} className="border-t border-slate-200 align-top dark:border-slate-700">
            <th scope="row" className="px-2 py-2 font-medium">{row.keyword}</th>
            <td className="px-2 py-2">{row.previous === "keep" ? "Giữ" : "Loại"}</td>
            <td className="px-2 py-2">{row.current === "keep" ? "Giữ" : "Loại"}</td>
            <td className="px-2 py-2">{reasonLabels[row.reason] ?? row.reason}
              {row.conflictingProductKey && <p>{[row.conflictingTitle, row.conflictingProductKey, row.conflictingKeyword].filter(Boolean).join(" · ")}</p>}
            </td>
          </tr>)}</tbody>
      </table>
    </div>
  </details>;
}
