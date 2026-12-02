import { z } from "zod";

import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type { StoreConfig } from "../types";

import { categoryMetafieldContextHash } from "./category-metafields";
import type { CategoryMetafieldContext, CategoryMetafieldDefinition } from "./category-metafields";
import { SeoWorkerError } from "./protocol";

const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const validation = z.object({ name: z.string(), value: z.string().nullable() });
const definition = z.object({ name: z.string(), namespace: z.string(), key: z.string(),
  type: z.object({ name: z.string() }), validations: z.array(validation) });
const definitionsPage = z.object({ nodes: z.array(definition), pageInfo });

/** Read-only, store-scoped catalog. Never activate definitions or create shared metaobjects during SEO. */
export function createCategoryMetafieldService(client: Pick<ShopifyGraphqlClient, "query">,
  resolveStore: (storeId: string) => StoreConfig | undefined): {
    readonly load: (storeId: string, categoryId: string, productId?: string) => Promise<CategoryMetafieldContext>;
  } {
  return { async load(storeId, categoryId, productId) {
    const store = resolveStore(storeId);
    if (!store) throw new SeoWorkerError("CATEGORY_METAFIELDS_UNAVAILABLE");
    if (!/^gid:\/\/shopify\/TaxonomyCategory\/[\w-]+$/.test(categoryId)) throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_INVALID");
    const definitions = new Map<string, CategoryMetafieldDefinition>();
    for (const source of ["standardMetafieldDefinitionTemplates", "metafieldDefinitions"] as const) {
      let after: string | null = null;
      const seen = new Set<string>();
      do {
        const document = source === "metafieldDefinitions"
          ? "query CategoryActiveDefinitions($category: String!, $after: String) { metafieldDefinitions(ownerType: PRODUCT, constraintStatus: CONSTRAINED_ONLY, constraintSubtype: {key: \"category\", value: $category}, first: 100, after: $after) { nodes { name namespace key type { name } validations { name value } } pageInfo { hasNextPage endCursor } } }"
          : "query CategoryDefinitionTemplates($category: String!, $after: String) { standardMetafieldDefinitionTemplates(constraintStatus: CONSTRAINED_ONLY, constraintSubtype: {key: \"category\", value: $category}, first: 100, after: $after) { nodes { name namespace key type { name } validations { name value } } pageInfo { hasNextPage endCursor } } }";
        const response = await client.query<Record<string, unknown>>(store, document, { category: categoryId, after });
        const page = definitionsPage.parse(response[source]);
        for (const field of page.nodes) {
          const id = `${field.namespace}.${field.key}`;
          definitions.set(id, { ...field, id, type: field.type.name, active: source === "metafieldDefinitions",
            currentValue: null, choices: [] });
        }
        after = nextCursor(page.pageInfo, seen);
      } while (after);
    }
    const current = new Map<string, { type: string; value: string }>();
    let variantEvidence: readonly { readonly id: string; readonly name: string; readonly value: string }[] = [];
    if (productId) {
      const gid = productId.startsWith("gid://") ? productId : `gid://shopify/Product/${productId}`;
      if (!/^gid:\/\/shopify\/Product\/\d+$/.test(gid)) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
      let after: string | null = null;
      const seen = new Set<string>();
      do {
        const response = await client.query<unknown>(store,
          "query CategoryCurrentValues($id: ID!, $after: String) { product(id: $id) { options { name values } metafields(first: 100, after: $after) { nodes { namespace key type value } pageInfo { hasNextPage endCursor } } } }", { id: gid, after });
        const page = z.object({ product: z.object({ options: z.array(z.object({ name: z.string(), values: z.array(z.string()) })).optional(),
          metafields: z.object({ nodes: z.array(z.object({ namespace: z.string(), key: z.string(), type: z.string(), value: z.string() })), pageInfo }) }).nullable() }).parse(response).product;
        if (!page) throw new SeoWorkerError("PRODUCT_DELETED");
        for (const field of page.metafields.nodes) current.set(`${field.namespace}.${field.key}`, field);
        variantEvidence = (page.options ?? []).flatMap((option, groupIndex) => option.values.map((value, valueIndex) => ({
          id: `product-option-${groupIndex}-${valueIndex}`, name: option.name, value,
        })));
        after = nextCursor(page.metafields.pageInfo, seen);
      } while (after);
    }
    const fields: CategoryMetafieldDefinition[] = [];
    for (const field of definitions.values()) {
      const choices: { value: string; label: string }[] = [];
      const referenceId = field.validations.find(rule => rule.name === "metaobject_definition_id")?.value;
      if (field.type.includes("metaobject_reference") && referenceId) {
        const response = await client.query<unknown>(store, "query CategoryMetaobjectDefinition($id: ID!) { metaobjectDefinition(id: $id) { type } }", { id: referenceId });
        const metaobjectType = z.object({ metaobjectDefinition: z.object({ type: z.string() }).nullable() }).parse(response).metaobjectDefinition?.type;
        if (!metaobjectType) throw new SeoWorkerError("CATEGORY_METAFIELDS_UNAVAILABLE");
        let after: string | null = null;
        const seen = new Set<string>();
        do {
          const response = await client.query<unknown>(store, "query CategoryMetaobjectChoices($type: String!, $after: String) { metaobjects(type: $type, first: 100, after: $after) { nodes { id displayName } pageInfo { hasNextPage endCursor } } }", { type: metaobjectType, after });
          const page = z.object({ metaobjects: z.object({ nodes: z.array(z.object({ id: z.string(), displayName: z.string() })), pageInfo }) }).parse(response).metaobjects;
          choices.push(...page.nodes.map(node => ({ value: node.id, label: node.displayName })));
          after = nextCursor(page.pageInfo, seen);
        } while (after);
      } else {
        const choiceRule = field.validations.find(rule => rule.name === "choices");
        if (choiceRule?.value) {
          const values = z.array(z.string()).parse(JSON.parse(choiceRule.value) as unknown);
          choices.push(...values.map(value => ({ value, label: value })));
        }
      }
      const existing = current.get(field.id);
      if (existing && existing.type !== field.type) throw new SeoWorkerError("CATEGORY_METAFIELDS_STALE");
      fields.push({ ...field, currentValue: existing?.value ?? null, choices: choices.sort((a, b) => a.value.localeCompare(b.value)) });
    }
    const context = { version: 1 as const, storeId, categoryId, fields: fields.sort((a, b) => a.id.localeCompare(b.id)),
      ...(variantEvidence.length ? { variantEvidence } : {}) };
    return { ...context, sourceHash: categoryMetafieldContextHash(context) };
  } };
}

function nextCursor(page: z.infer<typeof pageInfo>, seen: Set<string>): string | null {
  if (!page.hasNextPage) return null;
  if (!page.endCursor || seen.has(page.endCursor)) throw new SeoWorkerError("CATEGORY_METAFIELDS_UNAVAILABLE");
  seen.add(page.endCursor);
  return page.endCursor;
}
