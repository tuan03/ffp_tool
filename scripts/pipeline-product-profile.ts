import { productProfilePresetKey } from "../gateway/product-profiles";
import { isMat } from "../gateway/product-profiles/rug-specifications";
import { normalizeProfileForm } from "../gateway/product-profiles/profile-form";
import { isNotebookProfile, BAG_KEY, COVER_KEY, isFixedPreaureumProfile, NIV_CHOICES, NIV_KEY, NIV_SIDE, NOTEBOOK_SET_KEY, WALLET_KEY } from "../gateway/product-profiles/store-presets";
import { salesPolicySchema } from "../gateway/product-profiles/types";

import type { SalesPolicy } from "../gateway/product-profiles/types";
import type { readFinalizationProfile } from "../gateway/product-profiles/seo-input";
import type { CrawlProduct } from "../src/modules/customization-normalizer";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

export function applyPipelineProfile(
  product: CrawlProduct, profile: ReturnType<typeof readFinalizationProfile>,
): CrawlProduct {
  const source = product.sourcePlatform === "manual" ? "manual" : product.sourcePlatform === "etsy" ? "etsy" : "amazon";
  const locked = productProfilePresetKey(source, product);
  const selected = productProfilePresetKey(source, { preset: profile.profileKey });
  const pending = product.productProfileResolution === "pending_ai" && !locked;
  const deferredRug = pending && source === "etsy" && product.etsyCatalogOnly === true
    && product.etsyPriceProfile === "chillgen" && selected?.startsWith("chillgen_");
  const deferredBag = pending && (source !== "etsy" || product.etsyPriceProfile === "preaurem")
    && (selected === BAG_KEY || selected === WALLET_KEY);
  const related = source === "manual" && locked && selected &&
    ((isNotebookProfile(locked) && isNotebookProfile(selected)) ||
      ([BAG_KEY, WALLET_KEY].includes(locked) && [BAG_KEY, WALLET_KEY].includes(selected)));
  const refinedMat = source !== "manual" && product.chillgenPresetLocked !== true && isMat(locked) && isMat(selected);
  if (!related && !refinedMat && locked !== selected && !deferredBag && !deferredRug) {
    throw new Error("PRODUCT_PROFILE_PRESET_MISMATCH");
  }
  const dimensions = Object.fromEntries(profile.optionOrder.map(name => [
    name, [...new Set(profile.variants.map(row => row.options[name]))],
  ]));
  const audited = product.customizerAuditStatus === "verified_custom" || product.customizerAuditStatus === "verified_static";
  const form = audited || source === "etsy" ? product.customization : product.customizationAuditSource ?? product.customization;
  const resolved: CrawlProduct = {
    ...product, variants: profile.variants,
    ...(form && (source === "amazon" || profile.profileKey === NIV_KEY)
      ? { customization: normalizeProfileForm(form, profile) } : {}),
    ...(pending ? {
      variantMatrix: {
        ...(isRecord(product.variantMatrix) ? product.variantMatrix : {}),
        dimensions, complete: true, expectedCount: profile.variants.length, discoveredCount: profile.variants.length,
      },
    } : {}),
    preset: source === "manual" || refinedMat ? selected : locked ?? selected ?? profile.variants[0]?.metadata.preset,
    profileKey: profile.profileKey, profileSalesPolicy: profile.salesPolicy,
    productProfileResolution: "resolved", productType: profile.shopifyProductType, optionOrder: profile.optionOrder,
  };
  readPipelinePolicy(resolved);
  return resolved;
}

export function readPipelinePolicy(product: CrawlProduct): SalesPolicy | undefined {
  const policy = salesPolicySchema.optional().parse(product.profileSalesPolicy);
  const key = product.profileKey;
  if (!isFixedPreaureumProfile(key)) return policy;
  const dimensions = key === COVER_KEY ? [2, 4, 2] : key === NOTEBOOK_SET_KEY ? [2, 2] : [2];
  const expected = dimensions.reduce((total, count) => total * count, 1);
  const order = product.optionOrder;
  const rows = product.variants ?? [];
  if (!policy?.fixedPrices || !Array.isArray(order) || order.length !== dimensions.length
    || new Set(order).size !== order.length || rows.length !== expected) {
    throw new Error("PRODUCT_PROFILE_INVALID");
  }
  const options = rows.map(row => {
    if (!isRecord(row) || !isRecord(row.options) || !isRecord(row.price) || row.price.currency !== "USD"
      || typeof row.price.amount !== "number" || !Number.isFinite(row.price.amount) || !(row.price.amount > 0) || row.compareAtPrice != null
      || !isRecord(row.metadata) || row.metadata.profileKey !== key) throw new Error("PRODUCT_PROFILE_INVALID");
    const values = row.options;
    if (Object.keys(values).length !== order.length || order.some(k => typeof k !== "string" || typeof values[k] !== "string" || !values[k].trim())) {
      throw new Error("PRODUCT_PROFILE_INVALID");
    }
    return order.map(k => values[k]);
  });
  if (key === NIV_KEY && (order[0] !== NIV_SIDE || options.some(([value], i) => value !== NIV_CHOICES[i]))) {
    throw new Error("PRODUCT_PROFILE_INVALID");
  }
  if (new Set(options.map(row => JSON.stringify(row))).size !== expected
    || dimensions.some((count, index) => new Set(options.map(row => row[index])).size !== count)) {
    throw new Error("PRODUCT_PROFILE_INVALID");
  }
  return policy;
}
