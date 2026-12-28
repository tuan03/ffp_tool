import type { CrawlProduct } from "../src/modules/customization-normalizer";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** A gallery observation may select a server-built table, never supply prices or options. */
export function applyEtsyGalleryCatalog(
  product: CrawlProduct,
  analysis: unknown,
  imageIds: readonly (string | undefined)[],
): CrawlProduct {
  if (product.sourcePlatform !== "etsy" || product.etsyCatalogOnly !== true
    || product.etsyPriceProfile !== "preaurem" || product.preset !== "preaureum_handbag_v1") return product;
  const { etsyWalletCatalog, ...bag } = product;
  if (!etsyWalletCatalog) return product;
  const ids = new Set(imageIds.filter((id): id is string => Boolean(id)));
  const evidence = record(analysis).evidence;
  const observations = Array.isArray(evidence) ? evidence.map(record).filter(entry =>
    typeof entry.imageId === "string" && ids.has(entry.imageId)
    && typeof entry.observation === "string" && entry.observation.trim()) : [];
  const match = observations.find(entry => entry.matchingWallet === "visible");
  if (!match) {
    const absent = ids.size > 0 && observations.every(entry => entry.matchingWallet === "absent")
      && new Set(observations.map(entry => entry.imageId)).size === ids.size;
    return {
      ...bag, etsyWalletDecision: { status: absent ? "absent" : "uncertain" },
      ...(!absent ? { warnings: [...(Array.isArray(bag.warnings) ? bag.warnings : []),
        "Chưa xác nhận được ví đi kèm từ ảnh. Chỉ áp dụng bảng giá túi."] } : {}),
    };
  }
  const { preset, variants } = record(etsyWalletCatalog);
  if (preset !== "preaureum_handbag_wallet_v1" || !Array.isArray(variants) || variants.length !== 6) {
    throw new Error("ETSY_INVALID_WALLET_CATALOG");
  }
  const dimensions: Record<string, string[]> = {};
  for (const variant of variants) {
    const { options, price } = record(variant);
    const { amount, currency } = record(price);
    if (currency !== "USD" || typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      throw new Error("ETSY_INVALID_WALLET_CATALOG");
    }
    for (const [key, value] of Object.entries(record(options))) {
      if (typeof value !== "string" || !value) throw new Error("ETSY_INVALID_WALLET_CATALOG");
      const values = dimensions[key] ??= [];
      if (!values.includes(value)) values.push(value);
    }
  }
  return {
    ...bag, preset, variants, etsyWalletDecision: { status: "visible", imageId: match.imageId },
    variantMatrix: { ...record(bag.variantMatrix), dimensions, expectedCount: variants.length, discoveredCount: variants.length },
  };
}

export function etsyCrawlEvidenceBlockers(product: CrawlProduct, profile: unknown): string[] {
  const blockers: string[] = [];
  const matrix = product.variantMatrix && typeof product.variantMatrix === "object"
    ? product.variantMatrix as Record<string, unknown>
    : {};
  if (matrix.complete !== true) {
    blockers.push("Tổ hợp biến thể Etsy chưa xác minh đầy đủ; không tự sync dữ liệu phỏng đoán.");
  }
  const sourceVariants = Array.isArray(product.sourceVariants) ? product.sourceVariants : [];
  const finalVariants = Array.isArray(product.variants) ? product.variants : [];
  if (product.requiresManualIntervention === true) blockers.push("Listing Etsy cần xác minh thủ công trước khi bàn giao.");
  const pendingProfile = (profile === "preaurem" || profile === "jeminise" || profile === "chillgen")
    && product.productProfileResolution === "pending_ai" && !product.preset && !finalVariants.length
    && product.etsyCatalogOnly === true && product.etsyPriceProfile === profile && matrix.complete === true
    && (matrix.optionsVerified === true || matrix.catalogListingVerified === true);
  const context = record(product.etsyContext);
  const verifiedListing = pendingProfile && matrix.catalogListingVerified === true
    && product.productDetails?.State === "active" && context.listingType === "physical"
    && typeof context.availableUnits === "number" && context.availableUnits > 0
    && product.media?.some(image => image.url?.trim())
    && ((product.customizerAuditStatus === "verified_static" && context.personalizable !== true)
      || (product.customizerAuditStatus === "verified_custom" && product.customization));
  if ((!sourceVariants.length && !verifiedListing) || (!pendingProfile && finalVariants.length === 0)) {
    blockers.push("Listing Etsy không có biến thể còn hàng hợp lệ để sync.");
  }
  const preset = product.preset;
  const matchesProfile = pendingProfile || (profile === "preaurem"
    ? preset === "preaureum_handbag_v1" || preset === "preaureum_handbag_wallet_v1"
    : (profile === "jeminise" || profile === "chillgen") && typeof preset === "string"
      && preset.startsWith(`${profile}_`) && product.etsyCatalogOnly === true);
  const usesCatalog = matchesProfile && product.etsyPriceProfile === profile
    && (matrix.optionsVerified === true || (product.etsyCatalogOnly === true && matrix.catalogListingVerified === true))
    && matrix.complete === true;
  const pricedVariants = usesCatalog ? finalVariants : [...sourceVariants, ...finalVariants];
  const hasMissingPrice = pricedVariants.some((variant) => {
    if (!variant || typeof variant !== "object") return true;
    const price = (variant as Record<string, unknown>).price;
    if (!usesCatalog) return price == null;
    if (!price || typeof price !== "object" || !("currency" in price) || price.currency !== "USD") return true;
    return !("amount" in price) || typeof price.amount !== "number" || !Number.isFinite(price.amount) || price.amount <= 0;
  });
  if (hasMissingPrice) {
    blockers.push("Thiếu giá bán USD/US đã xác minh cho ít nhất một biến thể Etsy.");
  }
  const etsyMeta = product.etsyMetadata && typeof product.etsyMetadata === "object"
    ? product.etsyMetadata as Record<string, unknown>
    : null;
  if (!usesCatalog && etsyMeta && etsyMeta.priceVerified === false) {
    blockers.push("Giá bán USD/US trên Etsy chưa xác minh được qua API/trình duyệt.");
  }
  if (Array.isArray(product.syncBlockers)) {
    for (const rawBlocker of product.syncBlockers) {
      if (typeof rawBlocker !== "string" || !rawBlocker.trim()) continue;
      // Personalization blockers still receive SEO + classification before parking in Cần xử lý.
      if (/personaliz|customiz|cá nhân hóa/i.test(rawBlocker)) continue;
      blockers.push(rawBlocker.trim());
    }
  }
  return [...new Set(blockers)];
}
