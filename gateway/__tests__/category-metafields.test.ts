import assert from "node:assert/strict";
import test from "node:test";

import { buildCategoryMetafieldWrites, categoryMetafieldContextHash, preResolveCategoryMetafields, revalidateCategoryMetafields, validateCategoryMetafieldProposal } from "../seo-worker/category-metafields";
import { createCategoryMetafieldService } from "../seo-worker/category-metafield-service";
import type { StoreConfig } from "../types";
import type { CategoryMetafieldContext } from "../seo-worker/category-metafields";

const context: CategoryMetafieldContext = {
  version: 1, storeId: "store-a", categoryId: "gid://shopify/TaxonomyCategory/aa-1", sourceHash: "a".repeat(64),
  fields: [{ id: "shopify.color-pattern", name: "Color", namespace: "shopify", key: "color-pattern",
    type: "list.metaobject_reference", active: true, currentValue: '["gid://shopify/Metaobject/1"]',
    choices: [{ value: "gid://shopify/Metaobject/1", label: "Black" }, { value: "gid://shopify/Metaobject/2", label: "Orange" }], validations: [] },
  { id: "shopify.fabric", name: "Fabric", namespace: "shopify", key: "fabric", type: "list.metaobject_reference",
    active: true, currentValue: '["gid://shopify/Metaobject/3"]', choices: [], validations: [] }],
};
const proposal = { version: 1, categoryId: context.categoryId, sourceHash: context.sourceHash, fields: [
  { id: "shopify.color-pattern", decision: "set", values: ["gid://shopify/Metaobject/2"], imageIds: ["front"], variantIds: [], reason: "Orange artwork visible" },
  { id: "shopify.fabric", decision: "missing", values: [], imageIds: [], variantIds: [], reason: "Cannot verify fabric from appearance; preserve existing value" },
] };

test("category proposals preserve unverified values and only project evidenced changes", () => {
  const validated = validateCategoryMetafieldProposal(proposal, context, { imageIds: ["front"], variantIds: [] });
  assert.equal(validated.fields[1].currentValue, context.fields[1].currentValue);
  assert.deepEqual(buildCategoryMetafieldWrites(validated), [{ namespace: "shopify", key: "color-pattern",
    type: "list.metaobject_reference", value: '["gid://shopify/Metaobject/2"]' }]);
});

test("category proposals reject stale contexts, foreign IDs, omissions and unsupported evidence", () => {
  for (const invalid of [undefined, { ...proposal, sourceHash: "b".repeat(64) },
    { ...proposal, categoryId: "other-category" }, { ...proposal, fields: [proposal.fields[0]] },
    { ...proposal, fields: [...proposal.fields, proposal.fields[0]] },
    { ...proposal, fields: [{ ...proposal.fields[0], values: ["gid://shopify/Metaobject/999"] }, proposal.fields[1]] },
    { ...proposal, fields: [{ ...proposal.fields[0], imageIds: ["foreign"] }, proposal.fields[1]] },
    { ...proposal, fields: [{ ...proposal.fields[0], imageIds: [] }, proposal.fields[1]] },
    { ...proposal, fields: [{ ...proposal.fields[0], decision: "remove" }, proposal.fields[1]] },
  ]) assert.throws(() => validateCategoryMetafieldProposal(invalid, context, { imageIds: ["front"], variantIds: [] }), /CATEGORY_METAFIELDS_/);
});

test("inactive and unsupported fields can be reported missing but cannot be written", () => {
  const inactive = { ...context, fields: context.fields.map(field => ({ ...field, active: false })) };
  assert.throws(() => validateCategoryMetafieldProposal(proposal, inactive, { imageIds: ["front"], variantIds: [] }), /CATEGORY_METAFIELDS_INVALID/);
  const missing = { ...proposal, fields: proposal.fields.map(field => ({ ...field, decision: "missing", values: [] })) };
  assert.deepEqual(buildCategoryMetafieldWrites(validateCategoryMetafieldProposal(missing, inactive, { imageIds: ["front"], variantIds: [] })), []);
});

test("sync rejects changed schemas and values but allows an already-applied retry", () => {
  const baseline = { ...context, sourceHash: categoryMetafieldContextHash(context) };
  const reviewed = validateCategoryMetafieldProposal({ ...proposal, sourceHash: baseline.sourceHash }, baseline, { imageIds: ["front"], variantIds: [] });
  assert.equal(revalidateCategoryMetafields(reviewed, baseline).fields[0].proposedValue, reviewed.fields[0].proposedValue);
  const applied = { ...baseline, fields: baseline.fields.map((field, index) => index === 0 ? { ...field, currentValue: reviewed.fields[0].proposedValue } : field) };
  assert.doesNotThrow(() => revalidateCategoryMetafields(reviewed, applied));
  for (const changed of [{ ...baseline, storeId: "other-store" },
    { ...baseline, fields: baseline.fields.map(field => ({ ...field, currentValue: null })) },
    { ...baseline, fields: baseline.fields.map(field => ({ ...field, type: "single_line_text_field" })) }]) {
    assert.throws(() => revalidateCategoryMetafields(reviewed, changed), /CATEGORY_METAFIELDS_STALE/);
  }
});

test("category catalog reads all pages and uses each store's definitions and reference choices", async () => {
  const calls: string[] = [];
  const service = createCategoryMetafieldService({ query: async <T>(store: StoreConfig, document: string, variables?: Record<string, unknown>): Promise<T> => {
    calls.push(`${store.storeId}:${variables?.after ?? "first"}`);
    const page = { hasNextPage: false, endCursor: null };
    const field = { name: "Material", namespace: "shopify", key: "material", type: { name: "list.metaobject_reference" },
      validations: [{ name: "metaobject_definition_id", value: `definition-${store.storeId}` }] };
    if (document.includes("CategoryDefinitionTemplates")) return { standardMetafieldDefinitionTemplates: { nodes: [field], pageInfo: page } } as T;
    if (document.includes("CategoryActiveDefinitions")) return { metafieldDefinitions: { nodes: [field], pageInfo: page } } as T;
    if (document.includes("CategoryMetaobjectDefinition")) return { metaobjectDefinition: { type: `material-${store.storeId}` } } as T;
    if (document.includes("CategoryMetaobjectChoices")) return { metaobjects: {
      nodes: [{ id: `gid://shopify/Metaobject/${store.storeId}-${variables?.after ? 2 : 1}`, displayName: "Cotton" }],
      pageInfo: variables?.after ? page : { hasNextPage: true, endCursor: "next" },
    } } as T;
    throw new Error("Unexpected query");
  } }, storeId => ({ storeId } as StoreConfig), { autoActivate: false });
  const first = await service.load("store-a", context.categoryId);
  const second = await service.load("store-b", "gid://shopify/TaxonomyCategory/hg-2");
  assert.equal(first.fields[0].active, true);
  assert.equal(first.fields[0].choices.length, 2);
  assert.match(first.fields[0].choices[0].value, /store-a/);
  assert.match(second.fields[0].choices[0].value, /store-b/);
  assert.notEqual(first.sourceHash, second.sourceHash);
  assert.equal(calls.length, 10);
});

test("category catalog auto-enables inactive standard definitions and materializes missing Taxonomy choices", async () => {
  const enabledTemplates: string[] = [];
  const upsertedHandles: string[] = [];
  const service = createCategoryMetafieldService({ query: async <T>(_store: StoreConfig, document: string, variables?: Record<string, unknown>): Promise<T> => {
    const page = { hasNextPage: false, endCursor: null };
    if (document.includes("CategoryDefinitionTemplates")) {
      return {
        standardMetafieldDefinitionTemplates: {
          nodes: [{
            id: "gid://shopify/StandardMetafieldDefinitionTemplate/11628",
            name: "Season",
            namespace: "shopify",
            key: "season",
            type: { name: "list.metaobject_reference" },
            validations: [],
          }],
          pageInfo: page,
        },
      } as T;
    }
    if (document.includes("CategoryActiveDefinitions")) {
      return { metafieldDefinitions: { nodes: [], pageInfo: page } } as T;
    }
    if (document.includes("CategoryEnableStandardDefinition")) {
      enabledTemplates.push(String(variables?.id));
      return {
        standardMetafieldDefinitionEnable: {
          createdDefinition: {
            id: "gid://shopify/MetafieldDefinition/782549352770",
            name: "Season",
            namespace: "shopify",
            key: "season",
            type: { name: "list.metaobject_reference" },
            validations: [{ name: "metaobject_definition_id", value: "gid://shopify/MetaobjectDefinition/47894790466" }],
          },
          userErrors: [],
        },
      } as T;
    }
    if (document.includes("CategoryTaxonomyAttributes")) {
      return {
        node: {
          attributes: {
            nodes: [{
              id: "gid://shopify/TaxonomyAttribute/1628",
              name: "Season",
              values: {
                nodes: [
                  { id: "gid://shopify/TaxonomyValue/20180", name: "Spring" },
                  { id: "gid://shopify/TaxonomyValue/10776", name: "Winter" },
                ],
              },
            }],
          },
        },
      } as T;
    }
    if (document.includes("CategoryMetaobjectDefinition")) {
      return { metaobjectDefinition: { type: "shopify--season" } } as T;
    }
    if (document.includes("CategoryMetaobjectChoices")) {
      return { metaobjects: { nodes: [], pageInfo: page } } as T;
    }
    if (document.includes("CategoryMetaobjectUpsert")) {
      const handle = (variables?.handle as { handle: string }).handle;
      upsertedHandles.push(handle);
      const label = ((variables?.metaobject as { fields: { key: string; value: string }[] }).fields.find(f => f.key === "label")?.value) ?? handle;
      return {
        metaobjectUpsert: {
          metaobject: { id: `gid://shopify/Metaobject/${handle}`, displayName: label },
          userErrors: [],
        },
      } as T;
    }
    throw new Error(`Unexpected query: ${document}`);
  } }, storeId => ({ storeId } as StoreConfig));

  const loaded = await service.load("store-new", "gid://shopify/TaxonomyCategory/hg-15-1-4-2");
  assert.deepEqual(enabledTemplates, ["gid://shopify/StandardMetafieldDefinitionTemplate/11628"]);
  assert.deepEqual(upsertedHandles, ["spring", "winter"]);
  assert.equal(loaded.fields.length, 1);
  assert.equal(loaded.fields[0].active, true);
  assert.deepEqual(loaded.fields[0].choices.map(c => c.label), ["Spring", "Winter"]);
});

function colorCatalog(options: { autoActivate?: boolean; existingGray?: boolean; rejectFirst?: boolean } = {}) {
  const pageInfo = { hasNextPage: false, endCursor: null };
  const colors = [{ id: "gid://shopify/TaxonomyValue/8", name: "Gray" }, { id: "gid://shopify/TaxonomyValue/1", name: "Black" }];
  const gray = { id: "gid://shopify/Metaobject/501", displayName: "Gray" };
  const black = { id: "gid://shopify/Metaobject/502", displayName: "Black" };
  const entries = options.existingGray ? [gray] : [];
  const writes: Record<string, unknown>[] = [];
  const service = createCategoryMetafieldService({ query: async <T>(_store: StoreConfig, document: string,
    variables?: Record<string, unknown>): Promise<T> => {
    const field = { name: "Color", namespace: "shopify", key: "color-pattern", type: { name: "list.metaobject_reference" },
      validations: [{ name: "metaobject_definition_id", value: "gid://shopify/MetaobjectDefinition/42" }] };
    if (document.includes("CategoryDefinitionTemplates")) return { standardMetafieldDefinitionTemplates: { nodes: [field], pageInfo } } as T;
    if (document.includes("CategoryActiveDefinitions")) return { metafieldDefinitions: { nodes: [field], pageInfo } } as T;
    if (document.includes("CategoryTaxonomyAttributes")) return { node: { attributes: { nodes: [
      { name: "Color", values: { nodes: colors } },
      { name: "Pattern", values: { nodes: [{ id: "gid://shopify/TaxonomyValue/2874", name: "Solid" }] } },
    ] } } } as T;
    if (document.includes("CategoryMetaobjectDefinition")) return { metaobjectDefinition: { type: "shopify--color-pattern" } } as T;
    if (document.includes("CategoryMetaobjectChoices")) return { metaobjects: { nodes: [...entries], pageInfo } } as T;
    if (document.includes("mutation")) {
      writes.push(variables ?? {});
      if (!document.includes("metaobjectCreate")) throw new Error("Never overwrite merchant-defined swatches");
      const rejected = options.rejectFirst && writes.length === 1;
      if (!rejected) {
        if (!entries.length) entries.push(gray);
        entries.push(black);
      }
      return Object.fromEntries(Object.keys(variables ?? {}).map(alias =>
        [alias, { metaobject: null, userErrors: rejected ? [{ code: "INVALID", message: "Invalid color" }] : [] }])) as T;
    }
    throw new Error("Unexpected color catalog query");
  } }, storeId => ({ storeId } as StoreConfig), { autoActivate: options.autoActivate ?? true });
  return { service, writes, gray, black };
}

test("Book Covers with an empty color catalog expose swatches to SEO and write the evidenced color only", async () => {
  const { service, writes, gray } = colorCatalog();
  const categoryId = "gid://shopify/TaxonomyCategory/os-1-1";
  const loaded = await service.load("sample", categoryId);
  const { actionableFields, preResolvedFields } = preResolveCategoryMetafields(loaded);
  assert.deepEqual(preResolvedFields, []);
  assert.equal(actionableFields[0]?.choices.length, 2);
  const inputs = Object.values(writes[0] ?? {}) as { type: string; fields: { key: string; value: string }[] }[];
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0]?.type, "shopify--color-pattern");
  assert.deepEqual(Object.fromEntries(inputs[0].fields.map(f => [f.key, f.value])), {
    label: "Gray", color_taxonomy_reference: '["gid://shopify/TaxonomyValue/8"]',
    pattern_taxonomy_reference: "gid://shopify/TaxonomyValue/2874",
  });
  const reviewed = validateCategoryMetafieldProposal({ version: 1, categoryId, sourceHash: loaded.sourceHash,
    fields: [{ ...proposal.fields[0], values: [gray.id], reason: "Gray cover visible in the front image" }] },
  loaded, { imageIds: ["front"], variantIds: [] });
  const validated = revalidateCategoryMetafields(reviewed, await service.load("sample", categoryId));
  assert.deepEqual(buildCategoryMetafieldWrites(validated), [{ namespace: "shopify", key: "color-pattern",
    type: "list.metaobject_reference", value: JSON.stringify([gray.id]) }]);
  assert.equal(writes.length, 1);
});

test("existing color entries are reused across categories, and read-only catalogs never create swatches", async () => {
  const { service, writes, gray } = colorCatalog({ existingGray: true });
  const loaded = await service.load("sample", context.categoryId);
  assert.equal(loaded.fields[0].choices[0]?.value, gray.id);
  assert.equal(loaded.fields[0].choices.length, 2);
  assert.equal(Object.keys(writes[0]).length, 1);
  assert.doesNotMatch(JSON.stringify(writes), /Gray/);
  await service.load("sample", "gid://shopify/TaxonomyCategory/os-1-1");
  assert.equal(writes.length, 1);
  const disabled = colorCatalog({ autoActivate: false });
  const empty = await disabled.service.load("sample", context.categoryId);
  assert.equal(disabled.writes.length, 0);
  assert.deepEqual(empty.fields[0].choices, []);
});

test("a rejected color creation does not cache an empty catalog as ready or invent color IDs", async () => {
  const { service, writes } = colorCatalog({ rejectFirst: true });
  const failed = await service.load("sample", context.categoryId);
  assert.deepEqual(failed.fields[0].choices, []);
  const blocked = preResolveCategoryMetafields(failed).preResolvedFields[0];
  assert.equal(blocked?.decision, "missing");
  assert.match(blocked?.reason ?? "", /shopify--color-pattern/);
  const retry = await service.load("sample", context.categoryId);
  assert.equal(retry.fields[0].choices.length, 2);
  assert.equal(writes.length, 2);
});

test("existing products expose actual Shopify options only as category evidence and track changes", async () => {
  let size = "Queen";
  const service = createCategoryMetafieldService({ query: async <T>(_store: StoreConfig, document: string): Promise<T> => {
    const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    if (document.includes("CategoryDefinitionTemplates")) return { standardMetafieldDefinitionTemplates: empty } as T;
    if (document.includes("CategoryActiveDefinitions")) return { metafieldDefinitions: empty } as T;
    return { product: { options: [{ name: "Size", values: [size] }], metafields: empty } } as T;
  } }, () => ({ storeId: "sample" } as StoreConfig));
  const first = await service.load("sample", context.categoryId, "123");
  assert.deepEqual(first.variantEvidence, [{ id: "product-option-0-0", name: "Size", value: "Queen" }]);
  size = "King";
  const changed = await service.load("sample", context.categoryId, "123");
  assert.notEqual(first.sourceHash, changed.sourceHash);
});

test("category retries accept their own mapped ID but preserve other manual or legacy Google categories", async () => {
  const categoryId = "gid://shopify/TaxonomyCategory/me-1-3";
  let fields: { namespace: string; key: string; type: string; value: string }[] = [];
  const service = createCategoryMetafieldService({ query: async <T>(_store: StoreConfig, document: string): Promise<T> => {
    const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    if (document.includes("CategoryDefinitionTemplates")) return { standardMetafieldDefinitionTemplates: empty } as T;
    if (document.includes("CategoryActiveDefinitions")) return { metafieldDefinitions: empty } as T;
    return { product: { options: [], metafields: { ...empty, nodes: fields } } } as T;
  } }, () => ({ storeId: "sample" } as StoreConfig));
  const initial = await service.load("sample", categoryId, "123");
  const mapped = { namespace: "mm-google-shopping", key: "google_product_category", type: "single_line_text_field", value: "543543" };
  fields = [mapped];
  assert.deepEqual(await service.load("sample", categoryId, "123"), initial);
  for (const field of [{ ...mapped, value: "999" }, { ...mapped, key: "google_product_type" }]) {
    fields = [field];
    const manual = await service.load("sample", categoryId, "123");
    assert.equal(manual.preserveGoogleProductCategory, true);
    assert.equal(revalidateCategoryMetafields({ ...manual, fields: [] }, initial).preserveGoogleProductCategory, true);
  }
});
