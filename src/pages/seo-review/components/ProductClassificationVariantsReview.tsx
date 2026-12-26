import type { SeoProductUiViewModel } from "../types";

interface NormalizedVariantRow {
  readonly index: number;
  readonly sku: string;
  readonly options: Readonly<Record<string, string>>;
  readonly priceLabel: string;
  readonly priceAmount: number | null;
  readonly compareAtLabel: string | null;
  readonly profileBadge: string | null;
}

interface NormalizedCustomizerControl {
  readonly id: string;
  readonly label: string;
  readonly kind: string;
  readonly required: boolean;
  readonly choicesCount: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readPrice(value: unknown): { readonly label: string; readonly amount: number | null } {
  if (typeof value === "number" && Number.isFinite(value)) {
    return { label: `$${value.toFixed(2)}`, amount: value };
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.replace(/[^0-9.]/g, ""));
    return {
      label: value.trim().startsWith("$") ? value.trim() : Number.isFinite(parsed) ? `$${parsed.toFixed(2)}` : value.trim(),
      amount: Number.isFinite(parsed) ? parsed : null,
    };
  }
  if (isRecord(value)) {
    const amount = typeof value.amount === "number" && Number.isFinite(value.amount) ? value.amount : null;
    const raw = readString(value.raw);
    if (raw) return { label: raw, amount };
    if (amount !== null) return { label: `$${amount.toFixed(2)}`, amount };
  }
  return { label: "—", amount: null };
}

function extractVariants(product: SeoProductUiViewModel): {
  readonly optionNames: readonly string[];
  readonly rows: readonly NormalizedVariantRow[];
  readonly profileKey: string | null;
} {
  const crawl = product.sourceCrawlProduct as unknown;
  if (!isRecord(crawl) || !Array.isArray(crawl.variants)) {
    return { optionNames: [], rows: [], profileKey: null };
  }

  const explicitOrder = Array.isArray(crawl.optionOrder)
    ? crawl.optionOrder.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    : [];
  const discoveredOrder: string[] = [...explicitOrder];
  let detectedProfileKey: string | null = null;

  const rows: NormalizedVariantRow[] = [];
  crawl.variants.forEach((rawVariant, index) => {
    if (!isRecord(rawVariant)) return;
    const options: Record<string, string> = {};
    if (isRecord(rawVariant.options)) {
      for (const [key, val] of Object.entries(rawVariant.options)) {
        const cleanVal = readString(val);
        if (!cleanVal) continue;
        options[key] = cleanVal;
        if (!discoveredOrder.includes(key)) discoveredOrder.push(key);
      }
    }
    const price = readPrice(rawVariant.price);
    const compareAt = readPrice(rawVariant.compareAtPrice);
    const metadata = isRecord(rawVariant.metadata) ? rawVariant.metadata : null;
    const profileKey = metadata ? readString(metadata.profileKey) : "";
    if (profileKey && !detectedProfileKey) detectedProfileKey = profileKey;

    rows.push({
      index: index + 1,
      sku: readString(rawVariant.sku) || readString(rawVariant.id) || `V${String(index + 1)}`,
      options,
      priceLabel: price.label,
      priceAmount: price.amount,
      compareAtLabel: compareAt.label !== "—" ? compareAt.label : null,
      profileBadge: profileKey || null,
    });
  });

  return { optionNames: discoveredOrder, rows, profileKey: detectedProfileKey };
}

function extractCustomizerControls(customization: unknown): readonly NormalizedCustomizerControl[] {
  if (!isRecord(customization)) return [];
  const lists: unknown[] = [];
  for (const key of ["controls", "fields", "options", "components", "surfaces"]) {
    if (Array.isArray(customization[key])) lists.push(...(customization[key] as unknown[]));
  }
  const controls: NormalizedCustomizerControl[] = [];
  const collectFromArray = (items: readonly unknown[]) => {
    for (const item of items) {
      if (!isRecord(item)) continue;
      if (Array.isArray(item.controls)) collectFromArray(item.controls as unknown[]);
      if (Array.isArray(item.fields)) collectFromArray(item.fields as unknown[]);
      const label = readString(item.label) || readString(item.name) || readString(item.title);
      const kind = readString(item.kind) || readString(item.type) || readString(item.inputType);
      if (!label && !kind) continue;
      const choicesCount = Array.isArray(item.choices)
        ? item.choices.length
        : Array.isArray(item.options)
          ? item.options.length
          : Array.isArray(item.values)
            ? item.values.length
            : null;
      controls.push({
        id: readString(item.id) || `${label}-${String(controls.length + 1)}`,
        label: label || kind,
        kind: kind || "field",
        required: Boolean(item.required),
        choicesCount,
      });
    }
  };
  collectFromArray(lists);
  return controls;
}

function formatCollectionLabel(collectionId: string): string {
  const shortId = collectionId.split("/").pop() ?? collectionId;
  return `Collection #${shortId}`;
}

export function ProductClassificationVariantsReview({
  product,
}: {
  readonly product: SeoProductUiViewModel;
}): React.JSX.Element {
  const target = product.coordinatorReview?.target;
  const crawl = product.sourceCrawlProduct;
  const { optionNames, rows: variants, profileKey } = extractVariants(product);

  const productType = target?.productType || readString(crawl?.productType) || "Chưa gán";
  const taxonomyCategory =
    product.category?.categoryFullName
    || product.category?.categoryName
    || target?.taxonomyCategoryId
    || "Chưa gán";

  const collectionIds = target?.collectionIds ?? [];

  const targetTags = Array.isArray(target?.derivedSeoTags)
    ? target.derivedSeoTags.map(tag => String(tag).trim()).filter(Boolean)
    : [];
  const crawlTags = Array.isArray(crawl?.tags)
    ? crawl.tags.map(tag => String(tag).trim()).filter(Boolean)
    : [];
  const autoSeoTags = product.tagging?.searchIntents.map(entry => entry.tag.trim()).filter(Boolean) ?? [];
  const tags = Array.from(new Set([...targetTags, ...crawlTags, ...autoSeoTags]));

  const customization = crawl?.customization;
  const customizerControls = extractCustomizerControls(customization);
  const hasCustomizer = Boolean(customization) && (customizerControls.length > 0 || (isRecord(customization) && Object.keys(customization).length > 0));
  const isPersonalized =
    hasCustomizer
    || Boolean(product.tagging?.personalization.hasVisibleCustomizationEvidence)
    || tags.some(tag => tag.toLowerCase() === "personalized" || tag.toLowerCase() === "has-customizer");

  const numericPrices = variants
    .map(row => row.priceAmount)
    .filter((value): value is number => value !== null);
  const minPrice = numericPrices.length > 0 ? Math.min(...numericPrices) : null;
  const maxPrice = numericPrices.length > 0 ? Math.max(...numericPrices) : null;
  const hasCompareAt = variants.some(row => row.compareAtLabel !== null);

  return (
    <div className="space-y-4 text-xs">
      <section
        aria-label="Phân loại và cá nhân hóa"
        className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Phân loại &amp; Cá nhân hóa</h4>
          <div className="flex flex-wrap items-center gap-1.5">
            {profileKey && (
              <span className="rounded-full bg-blue-50 px-2.5 py-0.5 font-mono text-[11px] font-medium text-blue-700 dark:bg-blue-950/60 dark:text-blue-300">
                Hồ sơ: {profileKey}
              </span>
            )}
            <span
              className={
                isPersonalized
                  ? "rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                  : "rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300"
              }
            >
              {isPersonalized ? "Có cá nhân hóa (Personalized)" : "Không cá nhân hóa"}
            </span>
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg bg-slate-50 px-3 py-2.5 dark:bg-slate-800/60">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">Shopify Product Type</div>
            <div className="mt-0.5 font-semibold text-slate-900 dark:text-slate-100">{productType}</div>
          </div>
          <div className="rounded-lg bg-slate-50 px-3 py-2.5 dark:bg-slate-800/60">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">Shopify Category</div>
            <div className="mt-0.5 break-all font-mono text-[11px] text-slate-800 dark:text-slate-200">{taxonomyCategory}</div>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Collections được gán ({String(collectionIds.length)})
          </div>
          {collectionIds.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {collectionIds.map(id => (
                <span
                  key={id}
                  title={id}
                  className="rounded-md bg-blue-50/80 px-2.5 py-1 font-mono text-[11px] text-blue-800 ring-1 ring-blue-200/80 dark:bg-blue-950/40 dark:text-blue-200 dark:ring-blue-800"
                >
                  {formatCollectionLabel(id)}
                </span>
              ))}
            </div>
          ) : (
            <p className="text-slate-500 dark:text-slate-400">Chưa gán Collection thủ công (Shopify tự ghép Smart Collection nếu khớp điều kiện).</p>
          )}
        </div>

        {target?.classificationReason && (
          <p className="rounded-lg bg-slate-50/70 px-3 py-2 text-[11px] leading-5 text-slate-600 dark:bg-slate-800/40 dark:text-slate-300">
            <span className="font-medium text-slate-700 dark:text-slate-200">Lý do phân loại AI:</span> {target.classificationReason}
          </p>
        )}
      </section>

      <section
        aria-label="Tags SEO"
        className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900"
      >
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Tags SEO</h4>
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            {String(tags.length)} tags
          </span>
        </div>
        {tags.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {tags.map(tag => (
              <span
                key={tag}
                className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700 dark:bg-slate-800 dark:text-slate-200"
              >
                {tag}
              </span>
            ))}
          </div>
        ) : (
          <p className="text-slate-500 dark:text-slate-400">Chưa có danh sách tag trong bản ghi này.</p>
        )}
      </section>

      <section
        aria-label="Bảng Size và Giá"
        className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Bảng Size / Option &amp; Giá</h4>
          <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700 dark:bg-slate-800 dark:text-slate-200">
            {String(variants.length)} biến thể
            {minPrice !== null && maxPrice !== null ? ` · $${minPrice.toFixed(2)} – $${maxPrice.toFixed(2)}` : ""}
          </span>
        </div>

        {variants.length === 0 ? (
          <p className="text-slate-500 dark:text-slate-400">Chưa có dữ liệu biến thể trong bản ghi này.</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-700">
            <table className="min-w-full divide-y divide-slate-200 text-left text-xs dark:divide-slate-800">
              <thead className="bg-slate-50 text-[11px] font-semibold text-slate-600 dark:bg-slate-800/80 dark:text-slate-300">
                <tr>
                  <th className="px-3 py-2">#</th>
                  {optionNames.map(name => (
                    <th key={name} className="px-3 py-2">{name}</th>
                  ))}
                  <th className="px-3 py-2 text-right">Giá bán</th>
                  {hasCompareAt && <th className="px-3 py-2 text-right">Giá gốc</th>}
                  <th className="px-3 py-2">SKU</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white dark:divide-slate-800 dark:bg-slate-900">
                {variants.map(variant => (
                  <tr key={`${variant.sku}-${String(variant.index)}`} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                    <td className="px-3 py-1.5 text-slate-400">{String(variant.index)}</td>
                    {optionNames.map(name => (
                      <td key={name} className="px-3 py-1.5 text-slate-800 dark:text-slate-200">
                        {variant.options[name] ?? "—"}
                      </td>
                    ))}
                    <td className="px-3 py-1.5 text-right font-mono font-medium text-slate-900 dark:text-slate-100">
                      {variant.priceLabel}
                    </td>
                    {hasCompareAt && (
                      <td className="px-3 py-1.5 text-right font-mono text-slate-400 line-through">
                        {variant.compareAtLabel ?? "—"}
                      </td>
                    )}
                    <td className="px-3 py-1.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      {variant.sku}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section
        aria-label="Form Customizer"
        className="space-y-2.5 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-900"
      >
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Form Customizer</h4>
          <span
            className={
              hasCustomizer
                ? "rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-700 dark:bg-blue-950/60 dark:text-blue-300"
                : "rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400"
            }
          >
            {hasCustomizer
              ? customizerControls.length > 0
                ? `${String(customizerControls.length)} trường tùy biến`
                : "Đang bật"
              : "Không dùng"}
          </span>
        </div>

        {!hasCustomizer ? (
          <p className="text-slate-500 dark:text-slate-400">Sản phẩm này không có form Customizer.</p>
        ) : (
          <div className="space-y-2.5">
            {customizerControls.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {customizerControls.map(control => (
                  <span
                    key={control.id}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] text-slate-800 dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-200"
                  >
                    <span className="font-medium">{control.label}</span>
                    <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      {control.kind}
                      {control.choicesCount !== null ? ` · ${String(control.choicesCount)}` : ""}
                      {control.required ? " · bắt buộc" : ""}
                    </span>
                  </span>
                ))}
              </div>
            )}
            <details className="rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 dark:border-slate-700 dark:bg-slate-800/40">
              <summary className="cursor-pointer text-[11px] font-medium text-slate-600 dark:text-slate-300">
                Xem JSON Customizer chi tiết
              </summary>
              <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-slate-600 dark:text-slate-300">
                {JSON.stringify(customization, null, 2)}
              </pre>
            </details>
          </div>
        )}
      </section>
    </div>
  );
}
