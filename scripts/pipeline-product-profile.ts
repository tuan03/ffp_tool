import { productProfilePresetKey } from "../gateway/product-profiles";
import { BAG_KEY, COVER_KEY, WALLET_KEY } from "../gateway/product-profiles/store-presets";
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
  const source = product.sourcePlatform === "etsy" ? "etsy" : "amazon";
  const locked = productProfilePresetKey(source, product);
  const selected = productProfilePresetKey(source, { preset: profile.profileKey });
  // Only gallery-deferred jobs may acquire a handbag table after normalization.
  const pending = product.productProfileResolution === "pending_ai" && !locked;
  if (locked !== selected && !(pending && (selected === BAG_KEY || selected === WALLET_KEY))) {
    throw new Error("PRODUCT_PROFILE_PRESET_MISMATCH");
  }
  const dimensions = Object.fromEntries(profile.optionOrder.map(name => [
    name, [...new Set(profile.variants.map(row => row.options[name]))],
  ]));
  const resolved: CrawlProduct = {
    ...product, variants: profile.variants,
    ...(pending ? {
      variantMatrix: {
        ...(isRecord(product.variantMatrix) ? product.variantMatrix : {}),
        dimensions, complete: true, expectedCount: profile.variants.length, discoveredCount: profile.variants.length,
      },
    } : {}),
    preset: locked ?? selected ?? profile.variants[0]?.metadata.preset,
    profileKey: profile.profileKey, profileSalesPolicy: profile.salesPolicy,
    productProfileResolution: "resolved", productType: profile.shopifyProductType, optionOrder: profile.optionOrder,
  };
  readPipelinePolicy(resolved);
  return resolved;
}

export function readPipelinePolicy(product: CrawlProduct): SalesPolicy | undefined {
  const policy = salesPolicySchema.optional().parse(product.profileSalesPolicy);
  if (product.profileKey !== COVER_KEY) return policy;
  const order = product.optionOrder;
  const rows = product.variants ?? [];
  if (!policy?.fixedPrices || !Array.isArray(order) || order.length !== 3 || rows.length !== 16) {
    throw new Error("PRODUCT_PROFILE_INVALID");
  }
  const options = rows.map(row => {
    if (!isRecord(row) || !isRecord(row.options) || !isRecord(row.price) || row.price.currency !== "USD"
      || typeof row.price.amount !== "number" || !(row.price.amount > 0) || row.compareAtPrice != null
      || !isRecord(row.metadata) || row.metadata.profileKey !== COVER_KEY) throw new Error("PRODUCT_PROFILE_INVALID");
    const values = row.options;
    if (Object.keys(values).length !== 3 || order.some(k => typeof k !== "string" || !values[k])) {
      throw new Error("PRODUCT_PROFILE_INVALID");
    }
    return JSON.stringify(order.map(k => values[k]));
  });
  if (new Set(options).size !== 16) throw new Error("PRODUCT_PROFILE_INVALID");
  return policy;
}
