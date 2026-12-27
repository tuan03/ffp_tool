import { z } from "zod";

import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type { StoreConfig } from "../types";

import { categoryMetafieldContextHash } from "./category-metafields";
import type { CategoryMetafieldContext, CategoryMetafieldDefinition } from "./category-metafields";
import { GOOGLE_CATEGORY_KEY, googleProductCategory } from "./google-product-category";
import { SeoWorkerError } from "./protocol";

const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const validation = z.object({ name: z.string(), value: z.string().nullable() });
const definition = z.object({
  id: z.string().optional(),
  name: z.string(),
  namespace: z.string(),
  key: z.string(),
  type: z.object({ name: z.string() }),
  validations: z.array(validation),
});
const definitionsPage = z.object({ nodes: z.array(definition), pageInfo });

const taxonomyCategoryAttributesResponse = z.object({
  node: z.object({
    attributes: z.object({
      nodes: z.array(z.object({
        id: z.string().optional(),
        name: z.string().optional(),
        values: z.object({
          nodes: z.array(z.object({ id: z.string(), name: z.string() })),
        }).optional(),
      })),
    }).optional(),
  }).nullable().optional(),
});

const enableStandardDefinitionResponse = z.object({
  standardMetafieldDefinitionEnable: z.object({
    createdDefinition: definition.nullable().optional(),
    userErrors: z.array(z.object({ message: z.string(), code: z.string().nullable().optional() })).optional(),
  }).optional(),
});

const metaobjectUpsertResponse = z.object({
  metaobjectUpsert: z.object({
    metaobject: z.object({ id: z.string(), displayName: z.string() }).nullable().optional(),
    userErrors: z.array(z.object({ message: z.string(), code: z.string().nullable().optional() })).optional(),
  }).optional(),
});

type TaxonomyChoice = { readonly id: string; readonly name: string };
type StoreChoice = { value: string; label: string };
type CategoryClient = Pick<ShopifyGraphqlClient, "query">;

async function readStoreChoices(client: CategoryClient, store: StoreConfig, type: string): Promise<StoreChoice[]> {
  const choices: StoreChoice[] = [];
  let after: string | null = null;
  const seen = new Set<string>();
  do {
    const response = await client.query<unknown>(
      store,
      "query CategoryMetaobjectChoices($type: String!, $after: String) { metaobjects(type: $type, first: 100, after: $after) { nodes { id displayName } pageInfo { hasNextPage endCursor } } }",
      { type, after },
    );
    const page = z.object({
      metaobjects: z.object({
        nodes: z.array(z.object({ id: z.string(), displayName: z.string() })),
        pageInfo,
      }),
    }).parse(response).metaobjects;
    choices.push(...page.nodes.map(node => ({ value: node.id, label: node.displayName })));
    after = nextCursor(page.pageInfo, seen);
  } while (after);
  return choices;
}

const COLOR_PATTERN_TYPE = "shopify--color-pattern";
// The standard Solid swatch is also valid for categories that don't expose a Pattern attribute.
const SOLID_PATTERN_ID = "gid://shopify/TaxonomyValue/2874";

async function ensureColorChoices(input: {
  readonly client: CategoryClient;
  readonly store: StoreConfig;
  readonly choices: StoreChoice[];
  readonly colors: readonly TaxonomyChoice[];
  readonly solidPatternId: string;
}): Promise<{ choices: StoreChoice[]; complete: boolean }> {
  const { client, store, choices, colors, solidPatternId } = input;
  const existing = new Set(choices.map(choice => choice.label.trim().toLowerCase()));
  const missing = colors.filter(color => !existing.has(color.name.trim().toLowerCase()));
  if (!missing.length) return { choices, complete: colors.length > 0 };

  // Create only. Deterministic handles let concurrent workers converge without editing merchant swatches.
  const variables: Record<string, unknown> = {};
  const declarations: string[] = [];
  const mutations: string[] = [];
  for (const color of missing.slice(0, 20)) {
    const id = /^gid:\/\/shopify\/TaxonomyValue\/(\d+)$/.exec(color.id)?.[1];
    if (!id || !color.name.trim()) continue;
    const alias = `color${mutations.length}`;
    declarations.push(`$${alias}: MetaobjectCreateInput!`);
    mutations.push(`${alias}: metaobjectCreate(metaobject: $${alias}) { userErrors { code } }`);
    variables[alias] = {
      type: COLOR_PATTERN_TYPE,
      handle: `ffp-color-${id}`,
      fields: [
        { key: "label", value: color.name },
        { key: "color_taxonomy_reference", value: JSON.stringify([color.id]) },
        { key: "pattern_taxonomy_reference", value: solidPatternId },
      ],
    };
  }
  if (!mutations.length) return { choices, complete: false };
  try {
    await client.query<unknown>(store, `mutation CategoryColorCreate(${declarations.join(", ")}) { ${mutations.join(" ")} }`,
      variables, { isWrite: true });
  } catch {
    // A timeout can leave a partial write. Reconcile from Shopify instead of replaying the mutation.
  }
  const confirmed = await readStoreChoices(client, store, COLOR_PATTERN_TYPE);
  const labels = new Set(confirmed.map(choice => choice.label.trim().toLowerCase()));
  return { choices: confirmed, complete: colors.every(color => labels.has(color.name.trim().toLowerCase())) };
}

function toMetaobjectHandle(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "value";
}

export interface CategoryMetafieldServiceOptions {
  /** Automatically activate inactive Shopify standard category metafields and materialize missing Taxonomy metaobject choices. Defaults to true. */
  readonly autoActivate?: boolean;
}

/** Store-scoped Category Metafield loader with idempotent auto-activation of standard Shopify category definitions and Taxonomy choices. */
export function createCategoryMetafieldService(
  client: Pick<ShopifyGraphqlClient, "query">,
  resolveStore: (storeId: string) => StoreConfig | undefined,
  options?: CategoryMetafieldServiceOptions,
): {
  readonly load: (storeId: string, categoryId: string, productId?: string) => Promise<CategoryMetafieldContext>;
} {
  const autoActivate = options?.autoActivate ?? true;
  const ensuredStoreCategories = new Set<string>();

  return {
    async load(storeId, categoryId, productId) {
      const store = resolveStore(storeId);
      if (!store) throw new SeoWorkerError("CATEGORY_METAFIELDS_UNAVAILABLE");
      if (!/^gid:\/\/shopify\/TaxonomyCategory\/[\w-]+$/.test(categoryId)) throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_INVALID");

      const definitions = new Map<string, CategoryMetafieldDefinition>();
      const templateIds = new Map<string, string>();

      for (const source of ["standardMetafieldDefinitionTemplates", "metafieldDefinitions"] as const) {
        let after: string | null = null;
        const seen = new Set<string>();
        do {
          const document = source === "metafieldDefinitions"
            ? "query CategoryActiveDefinitions($category: String!, $after: String) { metafieldDefinitions(ownerType: PRODUCT, constraintStatus: CONSTRAINED_ONLY, constraintSubtype: {key: \"category\", value: $category}, first: 100, after: $after) { nodes { id name namespace key type { name } validations { name value } } pageInfo { hasNextPage endCursor } } }"
            : "query CategoryDefinitionTemplates($category: String!, $after: String) { standardMetafieldDefinitionTemplates(constraintStatus: CONSTRAINED_ONLY, constraintSubtype: {key: \"category\", value: $category}, first: 100, after: $after) { nodes { id name namespace key type { name } validations { name value } } pageInfo { hasNextPage endCursor } } }";
          const response = await client.query<Record<string, unknown>>(store, document, { category: categoryId, after });
          const page = definitionsPage.parse(response[source]);
          for (const field of page.nodes) {
            const id = `${field.namespace}.${field.key}`;
            if (source === "standardMetafieldDefinitionTemplates" && field.id) {
              templateIds.set(id, field.id);
            }
            definitions.set(id, {
              name: field.name,
              namespace: field.namespace,
              key: field.key,
              id,
              type: field.type.name,
              validations: field.validations,
              active: source === "metafieldDefinitions",
              currentValue: null,
              choices: [],
            });
          }
          after = nextCursor(page.pageInfo, seen);
        } while (after);
      }

      const cacheKey = `${storeId}::${categoryId}`;
      const shouldEnsure = autoActivate && !ensuredStoreCategories.has(cacheKey);

      // Step 1: Automatically enable any inactive Shopify standard category metafield definitions for this store.
      if (shouldEnsure) {
        for (const [fieldId, field] of definitions.entries()) {
          if (field.active) continue;
          const templateId = templateIds.get(fieldId);
          if (!templateId) continue;
          try {
            const raw = await client.query<unknown>(
              store,
              "mutation CategoryEnableStandardDefinition($id: ID!) { standardMetafieldDefinitionEnable(ownerType: PRODUCT, id: $id) { createdDefinition { id name namespace key type { name } validations { name value } } userErrors { message code } } }",
              { id: templateId },
            );
            const parsed = enableStandardDefinitionResponse.safeParse(raw);
            const created = parsed.success ? parsed.data.standardMetafieldDefinitionEnable?.createdDefinition : null;
            if (created) {
              definitions.set(fieldId, {
                name: created.name,
                namespace: created.namespace,
                key: created.key,
                id: fieldId,
                type: created.type.name,
                validations: created.validations,
                active: true,
                currentValue: null,
                choices: [],
              });
            }
          } catch {
            // Fail-soft: keep inactive definition read-only when the store token lacks write permissions or mock omits mutations.
          }
        }
      }

      const current = new Map<string, { type: string; value: string }>();
      let variantEvidence: readonly { readonly id: string; readonly name: string; readonly value: string }[] = [];
      if (productId) {
        const gid = productId.startsWith("gid://") ? productId : `gid://shopify/Product/${productId}`;
        if (!/^gid:\/\/shopify\/Product\/\d+$/.test(gid)) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
        let after: string | null = null;
        const seen = new Set<string>();
        do {
          const response = await client.query<unknown>(
            store,
            "query CategoryCurrentValues($id: ID!, $after: String) { product(id: $id) { options { name values } metafields(first: 100, after: $after) { nodes { namespace key type value } pageInfo { hasNextPage endCursor } } } }",
            { id: gid, after },
          );
          const page = z.object({
            product: z.object({
              options: z.array(z.object({ name: z.string(), values: z.array(z.string()) })).optional(),
              metafields: z.object({
                nodes: z.array(z.object({ namespace: z.string(), key: z.string(), type: z.string(), value: z.string() })),
                pageInfo,
              }),
            }).nullable(),
          }).parse(response).product;
          if (!page) throw new SeoWorkerError("PRODUCT_DELETED");
          for (const field of page.metafields.nodes) current.set(`${field.namespace}.${field.key}`, field);
          variantEvidence = (page.options ?? []).flatMap((option, groupIndex) =>
            option.values.map((value, valueIndex) => ({
              id: `product-option-${groupIndex}-${valueIndex}`,
              name: option.name,
              value,
            })),
          );
          after = nextCursor(page.metafields.pageInfo, seen);
        } while (after);
      }

      // Step 2: Load official Shopify Taxonomy choice values once when we need to materialize missing metaobject choices.
      const taxonomyValuesByAttrName = new Map<string, readonly TaxonomyChoice[]>();
      const hasMetaobjectFields = [...definitions.values()].some(
        field => field.active && field.type.includes("metaobject_reference") && field.validations.some(r => r.name === "metaobject_definition_id" && Boolean(r.value)),
      );
      if (shouldEnsure && hasMetaobjectFields) {
        try {
          const raw = await client.query<unknown>(
            store,
            "query CategoryTaxonomyAttributes($id: ID!) { node(id: $id) { ... on TaxonomyCategory { attributes(first: 50) { nodes { ... on TaxonomyChoiceListAttribute { id name values(first: 100) { nodes { id name } } } } } } } }",
            { id: categoryId },
          );
          const parsed = taxonomyCategoryAttributesResponse.safeParse(raw);
          for (const attr of parsed.success ? (parsed.data.node?.attributes?.nodes ?? []) : []) {
            if (attr.name && attr.values?.nodes?.length) {
              taxonomyValuesByAttrName.set(attr.name.trim().toLowerCase(), attr.values.nodes);
              if (attr.id === "gid://shopify/TaxonomyAttribute/1") taxonomyValuesByAttrName.set("color", attr.values.nodes);
            }
          }
        } catch {
          // Fail-soft: proceed with existing store metaobject choices if taxonomy attribute lookup is unavailable.
        }
      }

      const fields: CategoryMetafieldDefinition[] = [];
      let colorsReady = true;
      for (const field of definitions.values()) {
        let choices: StoreChoice[] = [];
        const referenceId = field.validations.find(rule => rule.name === "metaobject_definition_id")?.value;
        if (field.type.includes("metaobject_reference") && referenceId) {
          const response = await client.query<unknown>(
            store,
            "query CategoryMetaobjectDefinition($id: ID!) { metaobjectDefinition(id: $id) { type } }",
            { id: referenceId },
          );
          const metaobjectType = z.object({
            metaobjectDefinition: z.object({ type: z.string() }).nullable(),
          }).parse(response).metaobjectDefinition?.type;
          if (!metaobjectType) throw new SeoWorkerError("CATEGORY_METAFIELDS_UNAVAILABLE");

          choices = await readStoreChoices(client, store, metaobjectType);

          // Materialize any missing official Shopify Taxonomy values as store metaobjects so AI always has the full choice list.
          const officialValues = shouldEnsure ? taxonomyValuesByAttrName.get(field.name.trim().toLowerCase()) : undefined;
          if (metaobjectType === COLOR_PATTERN_TYPE) {
            if (shouldEnsure && field.active && field.id === "shopify.color-pattern") {
              const catalog = await ensureColorChoices({
                client, store, choices, colors: taxonomyValuesByAttrName.get("color") ?? [],
                solidPatternId: taxonomyValuesByAttrName.get("pattern")?.find(value => value.name.toLowerCase() === "solid")?.id ?? SOLID_PATTERN_ID,
              });
              choices = catalog.choices;
              colorsReady = catalog.complete;
            }
          } else if (officialValues?.length) {
            const existingLabels = new Set(choices.map(choice => choice.label.trim().toLowerCase()));
            for (const taxVal of officialValues) {
              if (existingLabels.has(taxVal.name.trim().toLowerCase())) continue;
              try {
                const upsertRaw = await client.query<unknown>(
                  store,
                  "mutation CategoryMetaobjectUpsert($handle: MetaobjectHandleInput!, $metaobject: MetaobjectUpsertInput!) { metaobjectUpsert(handle: $handle, metaobject: $metaobject) { metaobject { id displayName } userErrors { message code } } }",
                  {
                    handle: { type: metaobjectType, handle: toMetaobjectHandle(taxVal.name) },
                    metaobject: {
                      fields: [
                        { key: "label", value: taxVal.name },
                        { key: "taxonomy_reference", value: taxVal.id },
                      ],
                    },
                  },
                );
                const parsed = metaobjectUpsertResponse.safeParse(upsertRaw);
                const createdObj = parsed.success ? parsed.data.metaobjectUpsert?.metaobject : null;
                if (createdObj && !choices.some(c => c.value === createdObj.id)) {
                  choices.push({ value: createdObj.id, label: createdObj.displayName });
                  existingLabels.add(createdObj.displayName.trim().toLowerCase());
                }
              } catch {
                // Fail-soft on individual choice upsert errors so existing choices remain usable.
              }
            }
          }
        } else {
          const choiceRule = field.validations.find(rule => rule.name === "choices");
          if (choiceRule?.value) {
            const values = z.array(z.string()).parse(JSON.parse(choiceRule.value) as unknown);
            choices.push(...values.map(value => ({ value, label: value })));
          }
        }
        const existing = current.get(field.id);
        if (existing && existing.type !== field.type) throw new SeoWorkerError("CATEGORY_METAFIELDS_STALE");
        fields.push({
          ...field,
          currentValue: existing?.value ?? null,
          choices: choices.sort((a, b) => a.value.localeCompare(b.value)),
        });
      }

      if (!colorsReady || fields.some(field => field.id === "shopify.color-pattern" && !field.choices.length)) {
        ensuredStoreCategories.delete(cacheKey);
      } else if (shouldEnsure && fields.every(f => f.active)) {
        ensuredStoreCategories.add(cacheKey);
      }

      // An already applied ID belongs to the same plan on retry. Preserve other merchant values.
      const existingGoogleId = current.get(`mm-google-shopping.${GOOGLE_CATEGORY_KEY}`)?.value.trim();
      const preserveGoogleProductCategory = current.get("mm-google-shopping.google_product_type")?.value.trim()
        || (existingGoogleId && existingGoogleId !== googleProductCategory(categoryId)?.value);
      const context = {
        version: 1 as const,
        storeId,
        categoryId,
        ...(preserveGoogleProductCategory ? { preserveGoogleProductCategory: true } : {}),
        fields: fields.sort((a, b) => a.id.localeCompare(b.id)),
        ...(variantEvidence.length ? { variantEvidence } : {}),
      };
      return { ...context, sourceHash: categoryMetafieldContextHash(context) };
    },
  };
}

function nextCursor(page: z.infer<typeof pageInfo>, seen: Set<string>): string | null {
  if (!page.hasNextPage) return null;
  if (!page.endCursor || seen.has(page.endCursor)) throw new SeoWorkerError("CATEGORY_METAFIELDS_UNAVAILABLE");
  seen.add(page.endCursor);
  return page.endCursor;
}
