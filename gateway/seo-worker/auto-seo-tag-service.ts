import { z } from "zod";

import { removeTechnicalProductTags } from "../../src/shared/product-tags";
import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type { StoreConfig } from "../types";

import { autoSeoTagContextHash } from "./auto-seo-tags";
import type { AutoSeoTagContext } from "./auto-seo-tags";
import { SeoWorkerError } from "./protocol";

const productPage = z.object({ product: z.object({
  tags: z.array(z.string()), options: z.array(z.object({ name: z.string(), values: z.array(z.string()) })),
  collections: z.object({ nodes: z.array(z.object({ id: z.string(), ruleSet: z.object({
    rules: z.array(z.object({ column: z.string(), relation: z.string(), condition: z.string() })),
  }).nullable() })), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) }),
}).nullable() });

export function createAutoSeoTagService(client: Pick<ShopifyGraphqlClient, "query">,
  resolveStore: (storeId: string) => StoreConfig | undefined): {
    readonly load: (storeId: string, productId: string) => Promise<AutoSeoTagContext>;
  } {
  return { async load(storeId, rawProductId) {
    const store = resolveStore(storeId);
    const productId = rawProductId.replace(/^gid:\/\/shopify\/Product\//, "");
    if (!store || !/^\d+$/.test(productId)) throw new SeoWorkerError("AUTO_SEO_TAGS_UNAVAILABLE");
    const protectedTags = new Set<string>();
    const collectionRules: { id: string; conditions: string[] }[] = [];
    let originalTags: string[] = [];
    let variantOptions: { name: string; values: string[] }[] = [];
    let after: string | null = null;
    const seen = new Set<string>();
    do {
      const response: unknown = await client.query<unknown>(store,
        "query AutoSeoTagContext($id: ID!, $after: String) { product(id: $id) { tags options { name values } collections(first: 100, after: $after) { nodes { id ruleSet { rules { column relation condition } } } pageInfo { hasNextPage endCursor } } } }",
        { id: `gid://shopify/Product/${productId}`, after });
      const product: z.infer<typeof productPage>["product"] = productPage.parse(response).product;
      if (!product) throw new SeoWorkerError("PRODUCT_DELETED");
      if (after && JSON.stringify([...product.tags].sort()) !== JSON.stringify(originalTags)) throw new SeoWorkerError("AUTO_SEO_TAGS_STALE");
      originalTags = [...product.tags].sort();
      variantOptions = product.options.map(option => ({ name: option.name, values: [...option.values] }));
      for (const tag of removeTechnicalProductTags(originalTags)) if (tag.includes(":") && !/^seo:/i.test(tag)) protectedTags.add(tag);
      for (const collection of product.collections.nodes) {
        const rules = collection.ruleSet?.rules.filter(rule => rule.column === "TAG") ?? [];
        if (rules.some(rule => rule.relation !== "EQUALS" || !rule.condition.trim())) throw new SeoWorkerError("AUTO_SEO_TAG_COLLECTION_RULES_UNSUPPORTED");
        for (const rule of rules) {
          if (/^(asin|ffp-source|seo)\s*:/i.test(rule.condition)) throw new SeoWorkerError("AUTO_SEO_TAG_COLLECTION_RULES_UNSUPPORTED");
          const current = originalTags.find(tag => tag.toLowerCase() === rule.condition.toLowerCase());
          if (current) protectedTags.add(current);
        }
        if (rules.length) collectionRules.push({ id: collection.id, conditions: rules.map(rule => rule.condition).sort() });
      }
      const page = product.collections.pageInfo;
      if (!page.hasNextPage) break;
      if (!page.endCursor || seen.has(page.endCursor)) throw new SeoWorkerError("AUTO_SEO_TAGS_UNAVAILABLE");
      after = page.endCursor;
      seen.add(page.endCursor);
    } while (after);
    const context = { version: 1 as const, storeId, productId, originalTags, protectedTags: [...protectedTags].sort(), variantOptions,
      collectionRules: collectionRules.sort((a, b) => a.id.localeCompare(b.id)) };
    return { ...context, sourceHash: autoSeoTagContextHash(context) };
  } };
}
