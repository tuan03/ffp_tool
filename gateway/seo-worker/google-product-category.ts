import { readFileSync } from "node:fs";

const PREFIX = "gid://shopify/TaxonomyCategory/";
export const GOOGLE_CATEGORY_KEY = "google_product_category";

// ID-only projection of Shopify's Google integration. See docs/category-metafields.md.
let categories: ReadonlyMap<string, string> | undefined;
function lookup(): ReadonlyMap<string, string> {
  if (categories) return categories;
  const path = new URL("./taxonomy/shopify-to-google.json", import.meta.url);
  const entries: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error("INVALID_GOOGLE_CATEGORY_MAP");
  const ids = new Map<string, string>();
  for (const [id, value] of Object.entries(entries)) {
    if (typeof value !== "string" || !/^\d+$/.test(value)) throw new Error("INVALID_GOOGLE_CATEGORY_MAP");
    ids.set(id, value);
  }
  categories = ids;
  return ids;
}

export function googleProductCategory(categoryId?: string | null, hasExistingValue?: boolean): {
  namespace: "mm-google-shopping"; key: typeof GOOGLE_CATEGORY_KEY; type: "single_line_text_field"; value: string;
} | undefined {
  if (hasExistingValue || !categoryId?.startsWith(PREFIX)) return undefined;
  const value = lookup().get(categoryId.slice(PREFIX.length));
  return value ? { namespace: "mm-google-shopping", key: GOOGLE_CATEGORY_KEY, type: "single_line_text_field", value } : undefined;
}
