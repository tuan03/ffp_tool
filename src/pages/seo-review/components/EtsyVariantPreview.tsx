import { fromCustomizationNormalizerProduct } from "../../../modules/shopify-sync";
import { isCustomizationColor } from "../../../shared/customization-color";
import type { CrawlProduct } from "../../../modules/customization-normalizer";

export function EtsyVariantPreview({ product }: { readonly product?: CrawlProduct }): React.JSX.Element | null {
  if (!product || (product.sourcePlatform !== "etsy" && !product.sourceKey?.startsWith("etsy:"))) return null;
  try {
    const prepared = fromCustomizationNormalizerProduct(product);
    const summary = prepared.etsyVariantProjection;
    const hasColors = prepared.customization?.optionGroups?.some(group => isCustomizationColor(group.label));
    if (!summary && !(hasColors && prepared.variants?.length)) return null;
    const variantCount = summary?.variantCount ?? prepared.variants?.length;
    const formNote = hasColors ? "Khách chọn màu trong Customize, không tính thêm phí."
      : prepared.customization ? "Ô nhập chữ và tải ảnh vẫn nằm trong Customize." : "Không cần popup Customize.";
    return <section aria-label="Biến thể Etsy khi sync" className="m-5 space-y-1 rounded-lg border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-100">
      <p className="font-semibold">{variantCount} biến thể Shopify khi đồng bộ</p>
      {summary && <p>{summary.optionNames.join(" · ")} · Từ {summary.baseVariantCount} biến thể nguồn</p>}
      <p>{formNote} {summary && "Giới hạn store được kiểm tra trước khi sync."}</p>
    </section>;
  } catch (error: unknown) {
    const message = error instanceof Error && error.message.startsWith("ETSY_PERSONALIZATION")
      ? error.message.replace(/^ETSY_PERSONALIZATION[^:]*:\s*/, "") : "Chưa chuẩn bị được biến thể Etsy; cần kiểm tra dữ liệu nguồn trước khi sync.";
    return <section role="alert" className="m-5 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
      <p className="font-semibold">Cần xử lý biến thể Etsy</p><p>{message}</p>
    </section>;
  }
}
