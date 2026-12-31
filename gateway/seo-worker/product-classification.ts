import { z } from "zod";
import { removeTechnicalProductTags } from "../../src/shared/product-tags";
import { newProductSearchIntentsSchema, productSearchIntentsSchema } from "../../src/shared/product-search-tags";
import { SeoWorkerError } from "./protocol";
import { checkCollectionMembership, readCollectionAssignment } from "./collection-assignment";
import type { CollectionAssignment, MembershipDecision } from "./collection-assignment";
import { categoryMetafieldReviewSchema } from "./category-metafields";
import type { CategoryMetafieldReview } from "./category-metafields";

import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";
import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type { StoreConfig } from "../types";

export interface ClassificationCatalog {
  readonly collections: readonly { readonly id: string; readonly handle?: string; readonly title: string; readonly description: string; readonly assignment?: CollectionAssignment }[];
  readonly productTypes: readonly string[];
}

export interface TaxonomyCategoryCandidate {
  readonly id: string;
  readonly name: string;
  readonly fullName: string;
  readonly isLeaf: boolean;
}

export interface SeoTagProfile {
  readonly product: string;
  readonly theme: string;
  readonly audience: string;
  readonly occasion: string;
  readonly isPersonalized: boolean;
}

export interface ProductClassification {
  readonly status: "ready" | "needs_review";
  readonly collectionId?: string;
  readonly collections?: readonly { readonly collectionId: string; readonly evidence?: CollectionEvidence }[];
  readonly manualCollectionIds?: readonly string[];
  readonly collectionMembership?: "automatic";
  readonly issueCode?: Extract<MembershipDecision, { status: "needs_review" }>["issueCode"];
  readonly productType?: string;
  readonly taxonomyCategoryId?: string;
  readonly categoryMetafields?: CategoryMetafieldReview;
  readonly reason: string;
  readonly seoTagProfile?: SeoTagProfile;
  readonly searchIntents?: readonly {
    readonly tag: string;
    readonly intent: "product" | "theme" | "style" | "season" | "use" | "recipient";
    readonly imageIds: readonly string[];
    readonly reason: string;
  }[];
  /** Server-normalized from image-grounded search intents. */
  readonly derivedSeoTags?: readonly string[];
  /** Server-derived from current Shopify rules; never accepted from the model. */
  readonly collectionTags?: readonly string[];
  readonly evidence?: {
    readonly imageIds: readonly string[];
    readonly matchBasis?: "visual_theme" | "physical_product";
    readonly visualTheme: string;
    readonly collectionTheme: string;
    readonly alternatives: readonly { readonly collectionId: string; readonly whyNotChosen: string }[];
  };
}

const seoTagProfile = z.object({
  product: z.string().trim().min(1).max(80), theme: z.string().trim().max(80),
  audience: z.string().trim().max(80), occasion: z.string().trim().max(80),
  isPersonalized: z.boolean(),
}).strict();

const searchIntentsSchema = productSearchIntentsSchema;

export function getSearchIntentVariantContext(snapshot: unknown): readonly {
  readonly name: string;
  readonly values: readonly string[];
}[] {
  const parsed = z.object({ variants: z.array(z.unknown()).optional() }).passthrough().safeParse(snapshot);
  if (!parsed.success) return [];
  const options = new Map<string, Set<string>>();
  for (const variant of parsed.data.variants ?? []) {
    const candidate = z.object({ options: z.record(z.string(), z.unknown()) }).passthrough().safeParse(variant);
    if (!candidate.success) continue;
    for (const [name, value] of Object.entries(candidate.data.options)) {
      if (!name.trim() || name.length > 80 || typeof value !== "string"
        || !value.trim() || value.length > 120 || /[\u0000-\u001f]/.test(name + value)) continue;
      const values = options.get(name) ?? new Set<string>();
      if (values.size < 100) values.add(value.trim());
      if (options.size < 30 || options.has(name)) options.set(name, values);
    }
  }
  return [...options].map(([name, values]) => ({ name, values: [...values] }));
}

function deriveSeoTags(classification: ProductClassification): readonly string[] {
  if (!classification.searchIntents) return classification.derivedSeoTags ?? [];
  const tags = [...new Set((classification.searchIntents ?? []).map(entry => entry.tag.toLowerCase()))];
  return classification.seoTagProfile?.isPersonalized ? [...new Set([...tags, "personalized"])] : tags;
}

export function isAutomaticCollection(classification: ProductClassification | undefined): boolean {
  return classification?.collectionMembership === "automatic" || classification?.collectionTags !== undefined;
}

const classificationEvidence = z.object({
  matchBasis: z.enum(["visual_theme", "physical_product"]).optional(),
  imageIds: z.array(z.string().min(1)).min(1), visualTheme: z.string().trim().min(1).max(1000),
  collectionTheme: z.string().trim().min(1).max(1000),
  alternatives: z.array(z.object({ collectionId: z.string().min(1), whyNotChosen: z.string().trim().min(1).max(1000) }).strict()).max(3),
}).strict();

const collectionEvidence = classificationEvidence.omit({ alternatives: true }).required({ matchBasis: true });
type CollectionEvidence = z.infer<typeof collectionEvidence>;
export const classificationCollectionsSchema = z.array(z.object({
  collectionId: z.string().min(1).max(100), evidence: collectionEvidence,
}).strict()).min(1);
const savedCollectionsSchema = z.array(z.object({
  collectionId: z.string().min(1).max(100), evidence: collectionEvidence.optional(),
}).strict()).min(1);

function selectedIds(classification: Pick<ProductClassification, "collections" | "collectionId">): readonly string[] {
  return classification.collections?.map(entry => entry.collectionId)
    ?? (classification.collectionId ? [classification.collectionId] : []);
}

export function manualClassificationCollectionIds(classification: ProductClassification): readonly string[] {
  if (classification.status !== "ready") return [];
  if (classification.collections) return classification.manualCollectionIds ?? [];
  return isAutomaticCollection(classification) ? [] : selectedIds(classification);
}

export function buildClassificationSyncFields(input: {
  readonly classification?: ProductClassification;
  readonly collectionIds: readonly string[];
  readonly tags: readonly string[];
}): { readonly collectionsToJoin: string[]; readonly tags: string[]; readonly category?: string } {
  if (input.classification && input.classification.status !== "ready") throw new SeoWorkerError("CLASSIFICATION_UNRESOLVED");
  // Only new intent-based classifications replace the old FFP-generated tags.
  // Collection rules are added separately and retain their exact spelling.
  const baseTags = input.classification?.searchIntents
    ? input.tags.filter(tag => !/^seo:(product|theme|audience|occasion):/i.test(tag)
      && tag.toLowerCase() !== "personalized") : input.tags;
  const discoveryTags = input.classification ? deriveSeoTags(input.classification) : [];
  return {
    collectionsToJoin: input.classification?.collections
      ? [...manualClassificationCollectionIds(input.classification)]
      : isAutomaticCollection(input.classification) ? [] : [...input.collectionIds],
    tags: removeTechnicalProductTags([...new Set([...baseTags, ...(input.classification?.collectionTags ?? []), ...discoveryTags])]),
    category: input.classification?.taxonomyCategoryId,
  };
}

// Worker submissions must be repaired before they can count as completed SEO.
// Legacy Review reads retain the tolerant validator below.
export function requireProductClassification(value: unknown, catalog: ClassificationCatalog, options: {
  readonly imageIds?: readonly string[];
  readonly requireProductType?: boolean;
  readonly fixedProductType?: string;
  readonly requireTaxonomyCategory?: boolean;
  readonly taxonomyCategory?: TaxonomyCategoryCandidate | null;
  readonly customizerAuditStatus?: "verified_static" | "verified_custom" | "error";
} = {}): ProductClassification {
  if (value == null) throw new SeoWorkerError("CLASSIFICATION_REQUIRED");
  const parsed = z.object({ status: z.enum(["ready", "needs_review"]), collectionId: z.string().optional(),
    collections: classificationCollectionsSchema.optional(),
    productType: z.string().trim().min(1).max(255).optional(), taxonomyCategoryId: z.string().trim().min(1).max(255).optional(),
    reason: z.string().trim().min(1).max(1000), seoTagProfile, searchIntents: z.unknown().optional(), evidence: classificationEvidence.optional() }).strict().safeParse(value);
  if (!parsed.success) throw new SeoWorkerError("CLASSIFICATION_INVALID");
  const intents = newProductSearchIntentsSchema.safeParse(parsed.data.searchIntents);
  if (!intents.success || intents.data.some(entry =>
    (options.imageIds && entry.imageIds.some(id => !options.imageIds?.includes(id)))
    || (/\b(personalized|personalised|custom|customized|customised|customizable)\b/i.test(entry.tag)
      && options.customizerAuditStatus !== "verified_custom"))) {
    throw new SeoWorkerError("CLASSIFICATION_SEO_TAGS_INVALID");
  }
  if (!catalog.collections.length) throw new SeoWorkerError("CLASSIFICATION_CATALOG_UNAVAILABLE");
  if (parsed.data.status !== "ready") throw new SeoWorkerError("CLASSIFICATION_UNRESOLVED");
  if (options.fixedProductType && parsed.data.productType && parsed.data.productType.toLowerCase() !== options.fixedProductType.toLowerCase()) {
    throw new SeoWorkerError("CLASSIFICATION_PRODUCT_TYPE_FIXED");
  }
  if (options.requireProductType !== false && !parsed.data.productType && !options.fixedProductType) {
    throw new SeoWorkerError("CLASSIFICATION_PRODUCT_TYPE_REQUIRED");
  }
  if (options.requireTaxonomyCategory) {
    if (!parsed.data.taxonomyCategoryId || !options.taxonomyCategory || !options.taxonomyCategory.isLeaf
        || parsed.data.taxonomyCategoryId !== options.taxonomyCategory.id) {
      throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_INVALID");
    }
  }
  if ((options.customizerAuditStatus === "verified_custom" && !parsed.data.seoTagProfile.isPersonalized)
      || (options.customizerAuditStatus !== "verified_custom" && parsed.data.seoTagProfile.isPersonalized)) {
    throw new SeoWorkerError("CLASSIFICATION_PERSONALIZATION_CONFLICT");
  }
  const ids = selectedIds(parsed.data);
  if ((parsed.data.collections && (parsed.data.collectionId || parsed.data.evidence)) || !ids.length
      || new Set(ids).size !== ids.length || ids.some(id => !catalog.collections.some(entry => entry.id === id))) {
    throw new SeoWorkerError("CLASSIFICATION_COLLECTION_INVALID");
  }
  if (parsed.data.collections) {
    if (options.imageIds && parsed.data.collections.some(entry => entry.evidence.imageIds.some(id => !options.imageIds?.includes(id)))) {
      throw new SeoWorkerError("CLASSIFICATION_EVIDENCE_REQUIRED");
    }
  } else if (options.imageIds) {
    const selected = catalog.collections.find(collection => collection.id === ids[0]);
    const evidence = parsed.data.evidence;
    if (!evidence || evidence.imageIds.some(id => !options.imageIds?.includes(id))
        || (selected?.assignment?.mode === "tags" && !evidence.matchBasis)
        || (catalog.collections.length > 1 && evidence.alternatives.length === 0)
        || evidence.alternatives.some(alternative => alternative.collectionId === ids[0]
          || !catalog.collections.some(collection => collection.id === alternative.collectionId))) {
      throw new SeoWorkerError("CLASSIFICATION_EVIDENCE_REQUIRED");
    }
  }
  const validated = validateProductClassification({ ...parsed.data, searchIntents: intents.data,
    ...(options.fixedProductType ? { productType: options.fixedProductType } : {}) }, catalog);
  if (validated.status !== "ready") {
    throw new SeoWorkerError(validated.issueCode ?? "CLASSIFICATION_UNRESOLVED", validated.reason ? [validated.reason] : undefined);
  }
  return { ...validated, derivedSeoTags: deriveSeoTags(validated) };
}

export interface FilteredCollectionSummary {
  readonly handle?: string;
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly assignment?: CollectionAssignment;
}

export function filterEligibleCollections(
  catalog: ClassificationCatalog,
  fixedProductType?: string,
): {
  readonly eligibleCollections: readonly FilteredCollectionSummary[];
  readonly excludedSummary: { readonly typeMismatchCount: number; readonly unsupportedRuleCount: number };
} {
  let typeMismatchCount = 0;
  let unsupportedRuleCount = 0;
  const eligibleCollections: FilteredCollectionSummary[] = [];
  for (const collection of catalog.collections) {
    const assignment = collection.assignment;
    if (assignment?.mode === "unsupported") {
      unsupportedRuleCount += 1;
      continue;
    }
    if (fixedProductType && assignment?.mode === "conditions") {
      const matchesFixedType = assignment.productTypes.some(type => type.toLowerCase() === fixedProductType.toLowerCase());
      if (assignment.match === "all" && assignment.productTypes.length > 0 && !matchesFixedType) {
        typeMismatchCount += 1;
        continue;
      }
      if (assignment.match === "any" && assignment.tags.length === 0 && !assignment.hasOtherConditions && assignment.productTypes.length > 0 && !matchesFixedType) {
        typeMismatchCount += 1;
        continue;
      }
    }
    const compactDescription = collection.description.replace(/\s+/g, " ").trim().slice(0, 240);
    eligibleCollections.push({
      id: collection.id,
      ...(collection.handle ? { handle: collection.handle } : {}),
      title: collection.title,
      description: compactDescription,
      ...(assignment ? { assignment } : {}),
    });
  }
  return { eligibleCollections, excludedSummary: { typeMismatchCount, unsupportedRuleCount } };
}

export function requiresProductClassification(job: GptSeoJob): boolean {
  return (job.execution.source === "amazon" || job.execution.source === "etsy" || job.execution.source === "manual") && z.object({
    crawlerClassificationMode: z.enum(["automatic", "manual"]),
  }).passthrough().safeParse(job.execution.originalSnapshot).success;
}

function readClassificationCandidate(value: unknown, catalog: ClassificationCatalog): ProductClassification {
  const parsed = z.object({ status: z.enum(["ready", "needs_review"]), collectionId: z.string().optional(),
    collections: savedCollectionsSchema.optional(),
    productType: z.string().trim().min(1).max(255).optional(), taxonomyCategoryId: z.string().trim().min(1).max(255).optional(),
    reason: z.string().trim().min(1).max(1000), seoTagProfile: seoTagProfile.optional(),
    searchIntents: searchIntentsSchema.optional(), derivedSeoTags: z.array(z.string()).optional(), evidence: classificationEvidence.optional(),
    categoryMetafields: categoryMetafieldReviewSchema.optional() }).safeParse(value);
  if (!parsed.success) return { status: "needs_review", reason: "Cần chọn collection và loại sản phẩm." };
  const candidate = parsed.data;
  const name = candidate.productType?.normalize("NFKC").replace(/\s+/g, " ").trim();
  const productType = catalog.productTypes.find(type => type.normalize("NFKC").trim().toLowerCase() === name?.toLowerCase()) ?? name;
  const ids = selectedIds(candidate);
  if (candidate.status !== "ready" || !productType || !ids.length || new Set(ids).size !== ids.length
      || ids.some(id => !catalog.collections.some(collection => collection.id === id))) {
    return { status: "needs_review", productType, reason: "Cần chọn collection hợp lệ và loại sản phẩm trước khi sync." };
  }
  return { ...candidate, status: "ready", productType };
}

function applyMembership(candidate: ProductClassification, collection: Pick<ClassificationCatalog["collections"][number], "title" | "assignment">): ProductClassification {
  if (candidate.status !== "ready" || !candidate.productType) return candidate;
  const decision = checkCollectionMembership(collection, {
    productType: candidate.productType, tags: removeTechnicalProductTags(deriveSeoTags(candidate)),
    isPhysicalFallback: candidate.evidence?.matchBasis === "physical_product",
  });
  return { ...candidate, ...decision };
}

function applyCollections(candidate: ProductClassification, collections: ClassificationCatalog["collections"]): ProductClassification {
  if (!candidate.collections) {
    const selected = collections.find(collection => collection.id === candidate.collectionId);
    return selected ? applyMembership(candidate, selected) : candidate;
  }
  const manualCollectionIds: string[] = [];
  const collectionTags = new Set<string>();
  for (const selection of candidate.collections) {
    const collection = collections.find(entry => entry.id === selection.collectionId);
    if (!collection) return { ...candidate, status: "needs_review", reason: "Collection đã bị xóa. Chọn lại tại Review." };
    const decision = checkCollectionMembership(collection, {
      productType: candidate.productType ?? "", tags: removeTechnicalProductTags(deriveSeoTags(candidate)),
      isPhysicalFallback: selection.evidence?.matchBasis === "physical_product",
    });
    if (decision.status !== "ready") return { ...candidate, ...decision };
    if (decision.collectionMembership !== "automatic") manualCollectionIds.push(collection.id);
    for (const tag of decision.collectionTags ?? []) collectionTags.add(tag);
  }
  return { ...candidate, manualCollectionIds, ...(collectionTags.size ? { collectionTags: [...collectionTags] } : {}) };
}

export function validateProductClassification(value: unknown, catalog: ClassificationCatalog): ProductClassification {
  const candidate = readClassificationCandidate(value, catalog);
  return candidate.status === "ready" ? applyCollections(candidate, catalog.collections) : candidate;
}

const taxonomyCategorySchema = z.object({ id: z.string().min(1), name: z.string().min(1), fullName: z.string().min(1), isLeaf: z.boolean() });

export function createTaxonomyCategoryService(client: Pick<ShopifyGraphqlClient, "query">,
  resolveStore: (storeId: string) => StoreConfig | undefined): {
    readonly search: (storeId: string, search: string) => Promise<readonly TaxonomyCategoryCandidate[]>;
    readonly resolve: (storeId: string, categoryId: string) => Promise<TaxonomyCategoryCandidate | null>;
  } {
  function storeFor(storeId: string): StoreConfig {
    const store = resolveStore(storeId);
    if (!store) throw new Error("CLASSIFICATION_STORE_REQUIRED");
    return store;
  }
  return {
    async search(storeId, search) {
      const cleanSearch = search.normalize("NFKC").replace(/\s+/g, " ").trim();
      if (!cleanSearch || cleanSearch.length > 120) throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_QUERY_INVALID");
      const response = await client.query<{ taxonomy: { categories: { nodes: unknown[] } } }>(storeFor(storeId),
        "query SearchTaxonomyCategories($search:String!,$first:Int!){ taxonomy { categories(first:$first,search:$search){ nodes { id name fullName isLeaf } } } }",
        { search: cleanSearch, first: 20 });
      return response.taxonomy.categories.nodes.map(node => taxonomyCategorySchema.parse(node)).filter(category => category.isLeaf);
    },
    async resolve(storeId, categoryId) {
      const response = await client.query<{ node: unknown }>(storeFor(storeId),
        "query ReadTaxonomyCategory($id:ID!){ node(id:$id){ ... on TaxonomyCategory { id name fullName isLeaf } } }", { id: categoryId });
      const parsed = taxonomyCategorySchema.safeParse(response.node);
      return parsed.success ? parsed.data : null;
    },
  };
}

export async function validateLiveProductClassification({ client, store, candidate, catalog, taxonomyCategory }: {
  readonly client: Pick<ShopifyGraphqlClient, "query">;
  readonly store: StoreConfig;
  readonly candidate: unknown;
  readonly catalog: ClassificationCatalog;
  readonly taxonomyCategory?: TaxonomyCategoryCandidate | null;
}): Promise<ProductClassification> {
  // Evaluate live rules even when yesterday's rule, or a recently cached one, would reject the product.
  const classification = readClassificationCandidate(candidate, catalog);
  if (classification.status !== "ready") return classification;
  if (!classification.taxonomyCategoryId || !taxonomyCategory || !taxonomyCategory.isLeaf
      || taxonomyCategory.id !== classification.taxonomyCategoryId) {
    return { status: "needs_review", productType: classification.productType,
      reason: "Bắt buộc có Shopify Category hợp lệ. Chọn category lá và xác minh lại trước khi sync." };
  }
  const liveCollections: ClassificationCatalog["collections"][number][] = [];
  for (const id of selectedIds(classification)) {
    const live = await client.query<{ collection: { id: string; title: string; ruleSet: unknown } | null }>(store,
      "query ClassificationBeforeSync($id:ID!){ collection(id:$id){ id title ruleSet { appliedDisjunctively rules { column relation condition } } } }", { id });
    if (live.collection?.id === id) {
      liveCollections.push({ id, title: live.collection.title ?? catalog.collections.find(entry => entry.id === id)?.title ?? id,
        description: "", assignment: readCollectionAssignment(live.collection.ruleSet) });
    }
  }
  if (liveCollections.length !== selectedIds(classification).length) {
    return { status: "needs_review", productType: classification.productType,
      reason: "Collection đã bị xóa hoặc không thể gán trực tiếp. Chọn lại tại Review." };
  }
  return applyCollections(classification, liveCollections);
}

// Cache only complete catalogs, scoped to the connection, with concurrent reads coalesced.
export function createClassificationCatalogLoader(client: Pick<ShopifyGraphqlClient, "query">,
  resolveStore: (storeId: string) => StoreConfig | undefined): (storeId: string) => Promise<ClassificationCatalog> {
  const cache = new Map<string, { expiresAt: number; pending: Promise<ClassificationCatalog> }>();
  return async storeId => {
    const store = resolveStore(storeId);
    if (!store) throw new Error("CLASSIFICATION_STORE_REQUIRED");
    const key = `${store.storeId}:${store.shopDomain}`;
    const existing = cache.get(key);
    if (existing && existing.expiresAt > Date.now()) return existing.pending;
    const pending = (async () => {
      const collections: ClassificationCatalog["collections"][number][] = [];
      const productTypes = new Set<string>(store.productTypes ?? []);
      for (const kind of ["collections", "productTypes"] as const) {
        let cursor: string | null = null;
        const seen = new Set<string>();
        do {
          const document = kind === "collections"
            ? "query ClassificationCollections($after:String){ collections(first:250,after:$after){ edges { node { id title handle description ruleSet { appliedDisjunctively rules { column relation condition } } } } pageInfo { hasNextPage endCursor } } }"
            : "query ClassificationProductTypes($after:String){ productTypes(first:250,after:$after){ edges { node } pageInfo { hasNextPage endCursor } } }";
          const response: Record<string, { edges: { node: unknown }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }> = await client.query(store, document, { after: cursor });
          const page = response[kind];
          if (!page || !Array.isArray(page.edges)) throw new Error("CLASSIFICATION_CATALOG_UNAVAILABLE");
          for (const edge of page.edges) {
            if (kind === "productTypes") {
              if (typeof edge.node === "string" && edge.node.trim()) productTypes.add(edge.node.trim());
            } else {
              const node = z.object({ id: z.string(), title: z.string(), handle: z.string().optional(), description: z.string(), ruleSet: z.unknown() }).parse(edge.node);
              collections.push({ id: node.id, ...(node.handle ? { handle: node.handle } : {}), title: node.title, description: node.description.slice(0, 1000), assignment: readCollectionAssignment(node.ruleSet) });
            }
          }
          cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
          if (page.pageInfo.hasNextPage && (!cursor || seen.has(cursor))) throw new Error("CLASSIFICATION_CATALOG_PAGINATION_FAILED");
          if (cursor) seen.add(cursor);
        } while (cursor);
      }
      return { collections, productTypes: [...productTypes] };
    })();
    cache.set(key, { expiresAt: Date.now() + 60_000, pending });
    try { return await pending; } catch (error) { cache.delete(key); throw error; }
  };
}
