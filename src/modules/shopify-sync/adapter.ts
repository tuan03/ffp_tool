import { projectShopifyVariantOptions } from "./variant-options";
import { projectEtsyPersonalizationVariants } from "./etsy-personalization-variants";
import { assignAmazonVariantSkus, assignEtsyVariantSkus } from "./variant-sku";
import type {
  CrawlProduct,
  CustomizationAsset,
  CustomizationNormalizerOutput,
  ProductMediaItem,
} from "../customization-normalizer";
import type {
  ShopifyCustomizationAssetInput,
  ShopifyAeoFaqItem,
  ShopifyMediaInput,
  ShopifyProductCustomizerInput,
  ShopifySyncBatchInput,
  ShopifySyncProductInput,
  ShopifyVariantInput,
} from "./types";

export function buildProductDescriptionHtml(product: Partial<CrawlProduct>): string {
  const parts: string[] = [];

  if (product.description) {
    parts.push(`<div class="product-description"><p>${escapeHtml(product.description)}</p></div>`);
  }

  if (product.bulletPoints && product.bulletPoints.length > 0) {
    const listItems = product.bulletPoints
      .filter((bp) => bp.trim().length > 0)
      .map((bp) => `<li>${escapeHtml(bp)}</li>`)
      .join("\n");
    parts.push(`<div class="product-highlights"><h3>Highlights</h3><ul>\n${listItems}\n</ul></div>`);
  }

  if (product.productDetails && Object.keys(product.productDetails).length > 0) {
    const rows = Object.entries(product.productDetails)
      .map(
        ([key, val]) =>
          `<tr><td style="font-weight:600;padding:4px 8px;">${escapeHtml(key)}</td><td style="padding:4px 8px;">${escapeHtml(String(val))}</td></tr>`,
      )
      .join("\n");
    parts.push(
      `<div class="product-specs"><h3>Specifications</h3><table style="width:100%;border-collapse:collapse;"><tbody>\n${rows}\n</tbody></table></div>`,
    );
  }

  return parts.join("\n<br/>\n");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const JEMINISE_BEDDING_PRESETS = new Set(["jeminise_bedding_v2", "jeminise_bedding_v3"]);
const JEMINISE_BEDDING_OPTION_ORDER = ["Bedding Type", "Size", "Set Options"] as const;
const PREAUREUM_HANDBAG_PRESETS = new Set(["preaureum_handbag_v1", "preaureum_handbag_wallet_v1"]);
const PREAUREUM_HANDBAG_OPTION_ORDER = [
  "Size",
  "Would you like to purchase a matching Leather Long Wallet?",
] as const;
const CHILLGEN_RUG_PRESETS = new Set([
  "chillgen_rect_rug_v1",
  "chillgen_round_rug_v1",
  "chillgen_shaped_rug_v1",
  "chillgen_kitchen_runner_v1",
  "chillgen_hallway_runner_v1",
  "chillgen_doormat_v1",
  "chillgen_coir_doormat_v1",
]);
const CHILLGEN_RUG_OPTION_ORDER = ["Choose Your Size"] as const;
const LEGACY_COMFORTER_SIZES: Readonly<Record<string, string>> = {
  'Twin (68" x 86")': "Twin (173 x 218 cm)",
  'Full (79" x 90")': "Full (200 x 230 cm)",
  'Queen (90" x 90")': "Queen (228 x 228 cm)",
  'King (90" x 104")': "King (228 x 264 cm)",
};

function orderedVariantOptions(
  product: CrawlProduct,
  variantOptions: Readonly<Record<string, unknown>>,
): readonly (readonly [string, unknown])[] {
  const entries = Object.entries(variantOptions);
  const dynamicOptionOrder = (product as unknown as Record<string, unknown>).optionOrder;
  const customOrder = Array.isArray(dynamicOptionOrder)
    ? dynamicOptionOrder.filter((name): name is string => typeof name === "string" && name.trim().length > 0)
    : [];

  const order = customOrder.length > 0
    ? customOrder
    : typeof product.preset === "string"
      ? (JEMINISE_BEDDING_PRESETS.has(product.preset)
        ? JEMINISE_BEDDING_OPTION_ORDER
        : PREAUREUM_HANDBAG_PRESETS.has(product.preset)
          ? PREAUREUM_HANDBAG_OPTION_ORDER
          : CHILLGEN_RUG_PRESETS.has(product.preset)
            ? CHILLGEN_RUG_OPTION_ORDER
            : undefined)
      : undefined;
  if (!order) {
    return entries;
  }

  const orderedNames = new Set<string>(order);
  return [
    ...order.flatMap((optionName) =>
      Object.prototype.hasOwnProperty.call(variantOptions, optionName)
        ? [[optionName, variantOptions[optionName]] as const]
        : [],
    ),
    ...entries.filter(([optionName]) => !orderedNames.has(optionName)),
  ];
}

function normalizeJeminiseBeddingOptionValue(
  product: CrawlProduct,
  variantOptions: Readonly<Record<string, unknown>>,
  optionName: string,
  optionValue: unknown,
): string {
  const value = String(optionValue);
  if (
    product.preset === "jeminise_bedding_v2" &&
    variantOptions["Bedding Type"] === "Comforter" &&
    optionName === "Size"
  ) {
    return LEGACY_COMFORTER_SIZES[value] ?? value;
  }
  return value;
}

function originalSkuOptions(product: CrawlProduct, variant: ShopifyVariantInput): ShopifyVariantInput["optionValues"] {
  const audit = product.sizeOptionNormalization;
  if (!isRecord(audit) || audit.version !== 1 || typeof audit.sourceHash !== "string"
    || !/^[a-f0-9]{64}$/.test(audit.sourceHash) || !Array.isArray(audit.groups)) return undefined;
  const groups = audit.groups.filter(isRecord);
  return variant.optionValues?.map(option => {
    const matches = groups.filter(group => group.label === option.optionName);
    const group = matches[0];
    if (matches.length !== 1 || !group || typeof group.originalLabel !== "string" || !Array.isArray(group.choices)) return option;
    const choices = group.choices.filter(isRecord).filter(choice => choice.label === option.name);
    const choice = choices[0];
    if (choices.length !== 1 || !choice || typeof choice.originalLabel !== "string") return option;
    // The checkpoint contains an injective original/display mapping, not a new SKU.
    return { optionName: group.originalLabel, name: choice.originalLabel };
  });
}

function parseAeoFaq(value: unknown): readonly ShopifyAeoFaqItem[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const faq: ShopifyAeoFaqItem[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.question !== "string" || typeof entry.answer !== "string") {
      return undefined;
    }
    faq.push({ question: entry.question, answer: entry.answer });
  }
  return faq;
}

function normalizeAsin(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toUpperCase();
  return /^[A-Z0-9]{10}$/.test(normalized) ? normalized : undefined;
}

function normalizeEtsyId(value: unknown): string | undefined {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  return /^\d{6,20}$/.test(text) ? text : undefined;
}

function resolveEtsyListingId(product: CrawlProduct): string | undefined {
  const direct = normalizeEtsyId(product.sourceProductId);
  if (direct) return direct;
  if (typeof product.sourceKey === "string" && product.sourceKey.toLowerCase().startsWith("etsy:")) {
    return normalizeEtsyId(product.sourceKey.slice("etsy:".length));
  }
  return undefined;
}

function firstSourceVariantAsin(product: CrawlProduct): string | undefined {
  for (const sourceVariant of product.sourceVariants ?? []) {
    if (isRecord(sourceVariant)) {
      const asin = normalizeAsin(sourceVariant.asin);
      if (asin) return asin;
    }
  }
  return undefined;
}

function formatPrice(value: unknown, defaultVal = "0.00"): string {
  if (value == null) return defaultVal;
  if (typeof value === "number") return Number.isFinite(value) ? value.toFixed(2) : defaultVal;
  if (typeof value === "string") {
    const cleaned = value.replace(/[^0-9.]/g, "");
    return cleaned ? Number(cleaned).toFixed(2) : defaultVal;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.amount === "number") {
      return Number.isFinite(obj.amount) ? obj.amount.toFixed(2) : defaultVal;
    }
    if (typeof obj.amount === "string") {
      const cleaned = obj.amount.replace(/[^0-9.]/g, "");
      if (cleaned) return Number(cleaned).toFixed(2);
    }
    if (typeof obj.raw === "string") {
      const cleaned = obj.raw.replace(/[^0-9.]/g, "");
      if (cleaned) return Number(cleaned).toFixed(2);
    }
  }
  return defaultVal;
}

function formatOptionalPrice(value: unknown): string | undefined {
  if (value == null) return undefined;
  const price = formatPrice(value, "");
  return price && price !== "0.00" ? price : undefined;
}

export function fromCustomizationNormalizerProduct(
  product: CrawlProduct,
  options?: {
    readonly vendor?: string;
    readonly productType?: string;
    /** @deprecated Ignored: parent identity comes only from the crawl product. */
    readonly amazonParentAsin?: string;
  },
): ShopifySyncProductInput {
  const title = product.title || product.sourceTitle || "Custom Product";
  const descriptionHtml = typeof product.descriptionHtml === "string"
    ? product.descriptionHtml
    : buildProductDescriptionHtml(product);
  const seo = product.seo && typeof product.seo === "object"
    ? product.seo as {
        readonly title?: unknown;
        readonly description?: unknown;
        readonly aeo_quick_summary?: unknown;
        readonly aeo_faq?: unknown;
        readonly aeo_json_ld?: unknown;
      }
    : undefined;
  const aeoFaq = parseAeoFaq(seo?.aeo_faq);
  const hasAeo = seo?.aeo_quick_summary !== undefined ||
    seo?.aeo_faq !== undefined ||
    seo?.aeo_json_ld !== undefined;
  if (hasAeo && (typeof seo?.aeo_quick_summary !== "string" ||
      aeoFaq === undefined ||
      typeof seo.aeo_json_ld !== "string")) {
    throw new Error("AEO output requires a quick summary, FAQ items, and Schema.org JSON-LD.");
  }
  const aeo = hasAeo && typeof seo?.aeo_quick_summary === "string" &&
      aeoFaq !== undefined && typeof seo.aeo_json_ld === "string"
    ? {
        quickSummary: seo.aeo_quick_summary,
        faq: aeoFaq,
        jsonLd: seo.aeo_json_ld,
      }
    : undefined;

  const media: ShopifyMediaInput[] = (product.media || [])
    .filter((item: ProductMediaItem) => String(item.kind ?? "image").toLowerCase() !== "video")
    .map((item: ProductMediaItem) => ({
      originalSource: typeof item.processedUrl === "string" && item.processedUrl
        ? item.processedUrl
        : item.url,
      alt: item.alt || title,
      mediaContentType: "IMAGE",
      friendlyFileName: item.friendlyFileName,
    }));

  const isEtsy =
    product.sourcePlatform === "etsy" ||
    (typeof product.sourceKey === "string" && product.sourceKey.toLowerCase().startsWith("etsy:"));
  const etsyListingId = isEtsy ? resolveEtsyListingId(product) : undefined;
  const etsyListingUrl = isEtsy
    ? (typeof product.canonicalUrl === "string" && product.canonicalUrl.trim()
        ? product.canonicalUrl.trim()
        : etsyListingId
        ? `https://www.etsy.com/listing/${etsyListingId}`
        : undefined)
    : undefined;
  const syncBlockers = Array.isArray(product.syncBlockers)
    ? product.syncBlockers.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    : undefined;

  const tags = new Set<string>();

  let customizerInput: ShopifyProductCustomizerInput | null = null;
  const rawCustomization = product.customization;
  const amazonAsin = isEtsy
    ? undefined
    : normalizeAsin(product.asin)
      ?? normalizeAsin(rawCustomization?.source?.asin)
      ?? firstSourceVariantAsin(product);
  // An input/child ASIN is not evidence of family identity. Missing parent
  // metadata must fail preflight, not silently write a different identifier.
  const amazonParentAsin = isEtsy ? undefined : normalizeAsin(product.parentAsin);

  if (rawCustomization && typeof rawCustomization === "object") {
    const assets: ShopifyCustomizationAssetInput[] = (rawCustomization.assets || []).map(
      (asset: CustomizationAsset) => ({
        url: asset.url,
        alt: asset.alt,
        friendlyFileName: asset.friendlyFileName,
        roles: asset.roles,
        width: asset.width,
        height: asset.height,
      }),
    );

    customizerInput = {
      ...(rawCustomization as Record<string, unknown>),
      hasCustomization: true,
      assets,
      optionGroups: rawCustomization.optionGroups as readonly Record<string, unknown>[] | undefined,
      pricing: rawCustomization.pricing as Record<string, unknown> | undefined,
      textInputs: rawCustomization.textInputs as readonly Record<string, unknown>[] | undefined,
      surfaces: rawCustomization.surfaces as readonly Record<string, unknown>[] | undefined,
      placements: rawCustomization.placements as readonly Record<string, unknown>[] | undefined,
      product: rawCustomization.product as Record<string, unknown> | undefined,
      controlOrder: rawCustomization.controlOrder as readonly Record<string, unknown>[] | undefined,
      formUrl: rawCustomization.formUrl,
    };
  }

  const variants: ShopifyVariantInput[] = isEtsy
    ? assignEtsyVariantSkus(
        (product.variants || [])
          .filter(isRecord)
          .flatMap((v) => {
            const priceStr = formatPrice(v.price, "");
            if (!priceStr) return [];
            const compareAtPriceStr = formatOptionalPrice(v.compareAtPrice);
            const optionValues: Array<{ name: string; optionName: string }> = [];
            if (isRecord(v.options)) {
              for (const [optName, optVal] of orderedVariantOptions(product, v.options)) {
                optionValues.push({
                  optionName: optName,
                  name: String(optVal),
                });
              }
            }
            const etsyProductId =
              normalizeEtsyId(v.sourceVariantId) ??
              normalizeEtsyId(v.etsyProductId) ??
              normalizeEtsyId(v.productId);
            const variant: ShopifyVariantInput = {
              title: typeof v.title === "string" ? v.title : undefined,
              price: priceStr,
              compareAtPrice: compareAtPriceStr,
              sku: typeof v.sku === "string" ? v.sku : undefined,
              barcode: typeof v.barcode === "string" ? v.barcode : undefined,
              inventoryTracked: false,
              optionValues: optionValues.length > 0 ? optionValues : undefined,
              mediaUrl: typeof v.mediaUrl === "string" ? v.mediaUrl : undefined,
              ...(etsyProductId ? { etsyProductId } : {}),
            };
            return [{
              listingId: etsyListingId ?? "",
              etsyProductId,
              variant,
              identityOptionValues: originalSkuOptions(product, variant),
            }];
          }),
      )
    : assignAmazonVariantSkus(
        (product.variants || [])
          .filter(isRecord)
          .flatMap((v) => {
            const priceStr = formatPrice(v.price, "");
            if (!priceStr) return [];
            const compareAtPriceStr = formatOptionalPrice(v.compareAtPrice);
            // The family ID is not a SKU source. Options distinguish generated variants sharing an ASIN.
            const variantAsin = normalizeAsin(v.sourceAsin) ?? normalizeAsin(v.asin) ?? amazonAsin;
            const optionValues: Array<{ name: string; optionName: string }> = [];

            if (isRecord(v.options)) {
              for (const [optName, optVal] of orderedVariantOptions(product, v.options)) {
                optionValues.push({
                  optionName: optName,
                  name: normalizeJeminiseBeddingOptionValue(product, v.options, optName, optVal),
                });
              }
            }

            const variant: ShopifyVariantInput = {
              title: typeof v.title === "string" ? v.title : undefined,
              price: priceStr,
              compareAtPrice: compareAtPriceStr,
              sku: typeof v.sku === "string" ? v.sku : undefined,
              barcode: typeof v.barcode === "string" ? v.barcode : undefined,
              inventoryTracked: false, // Default to Inventory not tracked
              optionValues: optionValues.length > 0 ? optionValues : undefined,
              mediaUrl: typeof v.mediaUrl === "string" ? v.mediaUrl : undefined,
            };
            return [{ asin: variantAsin, variant, identityOptionValues: originalSkuOptions(product, variant) }];
          }),
      );

  const productType =
    typeof options?.productType === "string" && options.productType.trim() !== ""
      ? options.productType.trim()
      : product.categories && product.categories.length > 0
      ? String(product.categories[product.categories.length - 1])
      : "Custom Product";

  const project = isEtsy ? projectEtsyPersonalizationVariants : projectShopifyVariantOptions;
  const etsyContext = isRecord(product.etsyContext) ? product.etsyContext : undefined;
  const personalization = isRecord(etsyContext?.personalization) ? etsyContext.personalization : undefined;
  return project({
    ...(isEtsy && product.etsyCatalogOnly === true ? { etsyCatalogOnly: true } : {}),
    ...(Array.isArray(personalization?.questions) ? { etsyPersonalizationQuestions: personalization.questions.filter(isRecord) } : {}),
    id: product.id,
    sourceKey: typeof product.sourceKey === "string"
      ? product.sourceKey
      : isEtsy && etsyListingId
      ? `etsy:${etsyListingId}`
      : product.id,
    sourcePlatform: product.sourcePlatform === "manual" ? "manual" : isEtsy ? "etsy" : "amazon",
    amazonAsin,
    amazonParentAsin,
    etsyListingId,
    etsyListingUrl,
    ...(syncBlockers && syncBlockers.length > 0 ? { syncBlockers } : {}),
    title,
    descriptionHtml,
    handle: typeof product.handle === "string" ? product.handle : undefined,
    seo: typeof seo?.title === "string" && typeof seo.description === "string"
      ? { title: seo.title, description: seo.description }
      : undefined,
    aeo,
    vendor: options?.vendor ?? "FFP Store",
    productType,
    tags: Array.from(tags),
    media,
    variants: variants.length > 0 ? variants : undefined,
    customization: customizerInput,
    customizerAuditStatus: product.customizerAuditStatus,
    sourceUrl: product.canonicalUrl,
  });
}

export function fromCustomizationNormalizerBatch(
  batch: CustomizationNormalizerOutput,
  options?: {
    readonly vendor?: string;
    readonly productType?: string;
    /** @deprecated Ignored: each product retains its own parent identity. */
    readonly amazonParentAsin?: string;
  },
): ShopifySyncBatchInput {
  return {
    jobId: batch.jobId,
    products: batch.products.map((product) => fromCustomizationNormalizerProduct(product, options)),
  };
}
