/**
 * EXTERNAL ARCHITECTURE DEBT:
 * This file adapts generic module-api contracts to shopify-sync and customization-manager.
 * Per AGENTS.md, module-api must not depend on higher-level business modules.
 * DO NOT add new business module imports or dependencies to this file.
 * Scheduled for migration to orchestrator / consumer module internal adapters.
 */

import { removeTechnicalProductTags } from "../../shared/product-tags";

import { runModuleApi } from "./service";
import type {
  ModuleApiRunner,
  ShopifyExecutionMode,
  ShopifyFilesCreateResponse,
  ShopifyFilesBulkCreateResponse,
  ShopifyMetafieldsSetResponse,
  ShopifyProductsCreateResponse,
  ShopifyProductsGetResponse,
  ShopifyProductsListResponse,
  ShopifyProductsPreflightEtsyListingsResponse,
  ShopifyProductsUpdateResponse,
  ShopifyProduct,
  ShopifyVariantsBulkCreateResponse,
  ShopifyFilesDeleteResponse,
  ShopifyFilesListResponse,
  ShopifyMetafieldsGetResponse,
  ShopifyMetafieldsDeleteResponse,
} from "./types";
import type { CustomizationGateway } from "../customization-manager";
import type {
  CreateProductInput,
  CreateProductOutput,
  CreateVariantItem,
  CreateVariantsOutput,
  SetMetafieldInput,
  SetMetafieldOutput,
  ShopifyGateway,
  UploadFileInput,
  UploadFileOutput,
  UpdateProductInput,
  UpdateProductOutput,
} from "../shopify-sync";

export interface ShopifyGatewayAdapterOptions {
  readonly runner?: ModuleApiRunner;
  readonly mode?: ShopifyExecutionMode;
  readonly requestId?: string;
  readonly getRequestId?: (operation: string, payload?: unknown) => string;
}

export interface ResolveShopifyProductForSyncInput {
  readonly runner: ModuleApiRunner;
  readonly storeId: string;
  readonly sourceKey: string;
  readonly mappedProductId?: string;
  readonly handle?: string;
}

export interface ResolvedShopifyProductForSync {
  readonly product?: ShopifyProduct;
  readonly match: "mapping" | "source_tag" | "etsy_metafield" | "handle" | "none";
  readonly staleMappedProductId?: string;
}

function escapeShopifySearch(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function isShopifyProductGid(id?: string | null): boolean {
  if (!id || typeof id !== "string") return false;
  const trimmed = id.trim();
  return trimmed.startsWith("gid://shopify/Product/") || /^\d+$/.test(trimmed);
}

export function normalizeShopifyProductGid(id?: string | null): string | undefined {
  if (!id || typeof id !== "string") return undefined;
  const trimmed = id.trim();
  if (trimmed.startsWith("gid://shopify/Product/")) return trimmed;
  if (/^\d+$/.test(trimmed)) return `gid://shopify/Product/${trimmed}`;
  return undefined;
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "";
  }
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return canonicalJsonStringify((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJsonStringify(item) || "null").join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const v = obj[key];
    if (v !== undefined && typeof v !== "function" && typeof v !== "symbol") {
      entries.push(`${JSON.stringify(key)}:${canonicalJsonStringify(v)}`);
    }
  }
  return "{" + entries.join(",") + "}";
}

export function isInfrastructureError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") {
    const upper = code.trim().toUpperCase();
    return (
      upper === "SHOPIFY_AUTH_FAILED" ||
      upper === "SHOPIFY_NETWORK_ERROR" ||
      upper === "SHOPIFY_THROTTLED" ||
      upper === "SHOPIFY_PERMISSION_DENIED" ||
      upper === "SHOPIFY_UNKNOWN_WRITE_STATE" ||
      upper === "SHOPIFY_SECURITY_ERROR" ||
      upper === "AUTH_FAILED" ||
      upper === "NETWORK_ERROR" ||
      upper === "THROTTLED" ||
      upper === "PERMISSION_DENIED" ||
      upper === "UNKNOWN_WRITE_STATE"
    );
  }
  return false;
}

export async function resolveShopifyProductForSync(
  input: ResolveShopifyProductForSyncInput,
): Promise<ResolvedShopifyProductForSync> {
  const storeId = input.storeId.trim();
  const sourceKey = input.sourceKey.trim();
  const mappedProductId = input.mappedProductId?.trim();
  const handle = input.handle?.trim();
  if (!storeId || (!sourceKey && !handle)) {
    throw new Error("storeId and sourceKey or handle are required to reconcile a Shopify product.");
  }

  // 1. Try mapped ID if provided
  if (mappedProductId) {
    const validMappedId = normalizeShopifyProductGid(mappedProductId);
    if (validMappedId) {
      try {
        const mappedResponse = await input.runner({
          storeId,
          operation: "products.get",
          payload: { id: validMappedId, ...(sourceKey.startsWith("etsy:") ? { includeAllVariants: true } : {}) },
        }) as ShopifyProductsGetResponse;
        if (mappedResponse.data.product) {
          return { product: mappedResponse.data.product, match: "mapping" };
        }
      } catch (error) {
        if (isInfrastructureError(error)) {
          throw error;
        }
        // Fall back to handle / source tag lookup if products.get fails for mappedProductId
      }
    }
  }

  // 2. Try handle lookup if provided (handles are unique per Shopify store)
  if (handle) {
    try {
      const handleListed = (await input.runner({
        storeId,
        operation: "products.list",
        payload: {
          limit: 5,
          query: `handle:${escapeShopifySearch(handle)}`,
        },
      })) as ShopifyProductsListResponse;
      const candidateByHandle = handleListed.data?.products?.find(
        (p) => p.handle.toLowerCase() === handle.toLowerCase(),
      );
      if (candidateByHandle) {
        try {
          const detail = (await input.runner({
            storeId,
            operation: "products.get",
            payload: { id: candidateByHandle.id, ...(sourceKey.startsWith("etsy:") ? { includeAllVariants: true } : {}) },
          })) as ShopifyProductsGetResponse;
          return {
            product: detail.data?.product ?? candidateByHandle,
            match: "handle",
            ...(mappedProductId ? { staleMappedProductId: mappedProductId } : {}),
          };
        } catch (error) {
          if (isInfrastructureError(error)) {
            throw error;
          }
          return {
            product: candidateByHandle,
            match: "handle",
            ...(mappedProductId ? { staleMappedProductId: mappedProductId } : {}),
          };
        }
      }
    } catch (error) {
      if (isInfrastructureError(error)) {
        throw error;
      }
      // Fall back to source tag lookup
    }
  }

  // 3. Try source tag lookup
  if (sourceKey) {
    const sourceTag = `ffp-source:${sourceKey}`;
    try {
      const listed = await input.runner({
        storeId,
        operation: "products.list",
        payload: {
          limit: 10,
          query: `tag:"${escapeShopifySearch(sourceTag)}"`,
        },
      }) as ShopifyProductsListResponse;
      const candidate = listed.data?.products?.find((product) =>
        product.tags.includes(sourceTag) ||
        product.tags.some((t) => t.toLowerCase() === sourceTag.toLowerCase()) ||
        product.tags.some((t) => t.toLowerCase().includes(sourceKey.toLowerCase())),
      );
      if (candidate) {
        try {
          const detail = await input.runner({
            storeId,
            operation: "products.get",
            payload: { id: candidate.id, ...(sourceKey.startsWith("etsy:") ? { includeAllVariants: true } : {}) },
          }) as ShopifyProductsGetResponse;
          return {
            product: detail.data?.product ?? candidate,
            match: "source_tag",
            ...(mappedProductId ? { staleMappedProductId: mappedProductId } : {}),
          };
        } catch (error) {
          if (isInfrastructureError(error)) {
            throw error;
          }
          return {
            product: candidate,
            match: "source_tag",
            ...(mappedProductId ? { staleMappedProductId: mappedProductId } : {}),
          };
        }
      }
    } catch (error) {
      if (isInfrastructureError(error)) {
        throw error;
      }
    }

    if (sourceKey.toLowerCase().startsWith("etsy:")) {
      const listingId = sourceKey.slice("etsy:".length).trim();
      if (/^\d{6,20}$/.test(listingId)) {
        try {
          const preflight = (await input.runner({
            storeId,
            operation: "products.preflightEtsyListings",
            requestId: `etsy-sync-preflight-${crypto.randomUUID()}`,
            mode: "apply",
            payload: { listingIds: [listingId] },
          })) as ShopifyProductsPreflightEtsyListingsResponse;
          if (!preflight.data?.ready) throw new Error("ETSY_PREFLIGHT_NOT_READY: Cannot determine whether this Etsy listing already exists.");
          const matchedProductId = preflight.data?.matches?.find(
            (match) => match.listingId === listingId,
          )?.productId;
          if (matchedProductId) {
            const detail = (await input.runner({
              storeId,
              operation: "products.get",
              payload: { id: matchedProductId, includeAllVariants: true },
            })) as ShopifyProductsGetResponse;
            if (detail.data?.product) {
              return {
                product: detail.data.product,
                match: "etsy_metafield",
                ...(mappedProductId ? { staleMappedProductId: mappedProductId } : {}),
              };
            }
          }
        } catch (error) {
          // A failed or incomplete Etsy lookup cannot authorize a new product.
          throw error;
        }
      }
    }
  }

  return {
    match: "none",
    ...(mappedProductId ? { staleMappedProductId: mappedProductId } : {}),
  };
}

function stableRequestSuffix(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Creates a ShopifyGateway adapter that connects Rùa's shopify-sync workflow
 * to Hiệp's module-api and Shopify GraphQL Gateway.
 */
export function createShopifyGatewayAdapter(
  storeId: string,
  runner?: ModuleApiRunner,
): ShopifyGateway;
export function createShopifyGatewayAdapter(
  storeId: string,
  options?: ShopifyGatewayAdapterOptions,
): ShopifyGateway;
export function createShopifyGatewayAdapter(
  storeId: string,
  optionsOrRunner?: ShopifyGatewayAdapterOptions | ModuleApiRunner,
): ShopifyGateway {
  const cleanStoreId = typeof storeId === "string" ? storeId.trim() : "";
  if (!cleanStoreId) {
    throw new Error("storeId is required to create ShopifyGateway adapter");
  }

  const options: ShopifyGatewayAdapterOptions =
    typeof optionsOrRunner === "function"
      ? { runner: optionsOrRunner }
      : optionsOrRunner ?? {};
  const runner = options.runner ?? runModuleApi;
  const mode = options.mode ?? "apply";

  const resolveRequestId = (baseOp: string, payload?: unknown, stableKey?: string): string => {
    if (
      payload &&
      typeof payload === "object" &&
      typeof (payload as { requestId?: unknown }).requestId === "string" &&
      (payload as { requestId: string }).requestId.trim() !== ""
    ) {
      return (payload as { requestId: string }).requestId.trim();
    }
    if (
      Array.isArray(payload) &&
      payload.length > 0 &&
      payload[0] &&
      typeof payload[0] === "object" &&
      typeof (payload[0] as { requestId?: unknown }).requestId === "string" &&
      (payload[0] as { requestId: string }).requestId.trim() !== ""
    ) {
      return (payload[0] as { requestId: string }).requestId.trim();
    }
    if (options.getRequestId) {
      return options.getRequestId(baseOp, payload);
    }
    if (options.requestId && options.requestId.trim() !== "") {
      return `${options.requestId.trim()}-${baseOp}`;
    }
    const suffix = stableKey
      ? stableRequestSuffix(stableKey)
      : payload !== undefined
      ? stableRequestSuffix(canonicalJsonStringify(payload))
      : undefined;
    if (!suffix) {
      if (mode === "apply") {
        throw new Error(
          `Deterministic requestId could not be generated for apply operation '${baseOp}'. Provide an explicit requestId or payload.`,
        );
      }
      return `preview-${cleanStoreId}-${baseOp}`;
    }
    return `sync-${cleanStoreId}-${baseOp}-${suffix}`;
  };

  return {
    async getVariantLimits() {
      const response = await runner({ storeId: cleanStoreId, operation: "products.variantLimits" });
      return response.data;
    },
    async createProduct(input: CreateProductInput): Promise<CreateProductOutput> {
      const requestId = resolveRequestId("product-create", input, canonicalJsonStringify(input));
      const categoryId = typeof input.category === "string" && input.category.trim() !== ""
        ? input.category.trim() : undefined;
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "products.create",
        mode,
        requestId,
        payload: {
          product: {
            title: input.title,
            variantIdentity: input.variantIdentity,
            handle: input.handle,
            seo: input.seo,
            status: input.status,
            descriptionHtml: input.descriptionHtml,
            vendor: input.vendor,
            productType: input.productType,
            ...(categoryId ? { categoryId } : {}),
            tags: input.tags,
            collectionsToJoin: input.collectionsToJoin,
            metafields: input.metafields,
            media: input.media?.map((m) => ({
              originalSource: m.originalSource,
              alt: m.alt,
              mediaContentType: m.mediaContentType ?? "IMAGE",
            })),
            variants: input.variants?.map((v) => ({
              price: v.price,
              compareAtPrice: v.compareAtPrice,
              sku: v.sku,
              barcode: v.barcode,
              inventoryTracked: v.inventoryTracked ?? false,
              optionValues: v.optionValues?.map((ov) => ({
                optionName: ov.optionName,
                name: ov.name,
              })),
              mediaUrl: v.mediaUrl,
            })),
          },
        },
      })) as ShopifyProductsCreateResponse;

      if (!response?.data?.product?.id) {
        throw new Error("Failed to create product: missing product in response");
      }

      return {
        productId: response.data.product.id,
        productHandle: response.data.product.handle,
        createdVariantsCount: response.data.product.variants?.length,
        variants: response.data.product.variants?.map((variant) => ({
          id: variant.id,
          sku: variant.sku,
          title: variant.title,
        })),
        managedResources: {
          tags: input.tags,
          mediaIds: response.data.product.images?.flatMap((image) => image.id ? [image.id] : []) ?? [],
          variantIds: response.data.product.variants?.map((variant) => variant.id) ?? [],
        },
      };
    },

    async updateProduct(input: UpdateProductInput): Promise<UpdateProductOutput> {
      const current = (await runner({
        storeId: cleanStoreId,
        operation: "products.get",
        payload: { id: input.productId, ...(input.variantIdentity ? { includeAllVariants: true } : {}) },
      })) as ShopifyProductsGetResponse;
      if (!current.data.product) {
        throw new Error(`Shopify product ${input.productId} was not found before update.`);
      }

      if (
        !input.force &&
        input.expectedUpdatedAt &&
        current.data.product.updatedAt &&
        current.data.product.updatedAt !== input.expectedUpdatedAt
      ) {
        const conflictDetails = {
          code: "SHOPIFY_VERSION_CONFLICT" as const,
          productId: input.productId,
          sourceShopifyUpdatedAt: input.expectedUpdatedAt,
          currentShopifyUpdatedAt: current.data.product.updatedAt,
          currentProduct: {
            title: current.data.product.title,
            handle: current.data.product.handle,
            descriptionHtml: current.data.product.descriptionHtml,
            seo: current.data.product.seo
              ? {
                  title: current.data.product.seo.title,
                  description: current.data.product.seo.description,
                }
              : undefined,
          },
        };
        const conflictError = Object.assign(
          new Error(
            `Shopify product version conflict: product was modified at ${current.data.product.updatedAt}, but SEO was generated from version at ${input.expectedUpdatedAt}.`,
          ),
          {
            code: "SHOPIFY_VERSION_CONFLICT",
            details: conflictDetails,
          },
        );
        throw conflictError;
      }

      const previousManagedTags = new Set(input.previousManagedResources?.tags ?? []);
      const preservedTags = current.data.product.tags.filter((tag) => !previousManagedTags.has(tag));
      const nextTags = removeTechnicalProductTags([...new Set([...preservedTags, ...(input.tags ?? [])])]);
      const previousManagedMediaIds = input.previousManagedResources?.mediaIds ?? [];
      const unmanagedMediaIds = new Set(
        (current.data.product.images ?? []).flatMap((image) =>
          image.id && !previousManagedMediaIds.includes(image.id) ? [image.id] : []
        ),
      );
      const requestId = resolveRequestId(
        "product-update",
        input,
        canonicalJsonStringify({
          ...input,
          tags: nextTags,
        }),
      );
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "products.update",
        mode,
        requestId,
        payload: {
          id: input.productId,
          expectedUpdatedAt: input.expectedUpdatedAt,
          force: input.force,
          product: {
            ...(input.status ? { status: input.status } : {}),
            title: input.title,
            ...(input.handle !== undefined ? { handle: input.handle } : {}),
            seo: input.seo,
            descriptionHtml: input.descriptionHtml,
            vendor: input.vendor,
            productType: input.productType,
            ...(input.category ? { categoryId: input.category } : {}),
            ...(input.metafields?.length ? { metafields: input.metafields } : {}),
            tags: nextTags,
            collectionsToJoin: input.collectionsToJoin,
            media: input.media?.map((media) => ({
              originalSource: media.originalSource,
              alt: media.alt,
              mediaContentType: media.mediaContentType ?? "IMAGE",
            })),
            mediaIdsToDelete: previousManagedMediaIds,
            variantIdsToManage: input.previousManagedResources?.variantIds,
            variantIdentity: input.variantIdentity,
            variants: input.variants?.map((variant) => ({
              legacySku: variant.legacySku,
              etsyProductId: variant.etsyProductId,
              price: variant.price,
              compareAtPrice: variant.compareAtPrice,
              sku: variant.sku,
              barcode: variant.barcode,
              inventoryTracked: variant.inventoryTracked ?? false,
              optionValues: variant.optionValues?.map((option) => ({
                optionName: option.optionName,
                name: option.name,
              })),
              mediaUrl: variant.mediaUrl,
            })),
          },
        },
      })) as ShopifyProductsUpdateResponse;
      const refreshed = (await runner({
        storeId: cleanStoreId,
        operation: "products.get",
        payload: { id: input.productId, ...(input.variantIdentity ? { includeAllVariants: true } : {}) },
      })) as ShopifyProductsGetResponse;
      const refreshedProduct = refreshed.data.product ?? response.data.product;
      const synchronizedVariants =
        (response.data.product.variants && response.data.product.variants.length > 0
          ? response.data.product.variants
          : refreshedProduct.variants) ?? [];
      return {
        productId: refreshedProduct.id,
        productHandle: refreshedProduct.handle,
        createdVariantsCount: synchronizedVariants.length,
        variants: synchronizedVariants.map((variant) => ({
          id: variant.id,
          sku: variant.sku,
          title: variant.title,
        })),
        managedResources: {
          tags: input.tags,
          mediaIds: refreshedProduct.images?.flatMap((image) =>
            image.id && !unmanagedMediaIds.has(image.id) ? [image.id] : []
          ) ?? [],
          variantIds: synchronizedVariants.map((variant) => variant.id),
        },
      };
    },

    async createVariants(
      productId: string,
      variants: readonly CreateVariantItem[],
    ): Promise<CreateVariantsOutput> {
      if (!variants || variants.length === 0) {
        return { createdCount: 0 };
      }

      const requestId = resolveRequestId(
        "variants-bulk-create",
        { productId, variants },
        canonicalJsonStringify({ productId, variants }),
      );
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "variants.bulkCreate",
        mode,
        requestId,
        payload: {
          productId,
          variants: variants.map((v) => ({
            price: v.price,
            compareAtPrice: v.compareAtPrice,
            sku: v.sku,
            barcode: v.barcode,
            inventoryTracked: v.inventoryTracked ?? false,
            optionValues: v.optionValues?.map((ov) => ({
              name: ov.name,
              optionName: ov.optionName,
            })),
          })),
        },
      })) as ShopifyVariantsBulkCreateResponse;

      return {
        createdCount: response?.data?.createdCount ?? 0,
        variants: response?.data?.variants?.map((variant) => ({
          id: variant.id,
          sku: variant.sku,
          title: variant.title,
        })),
      };
    },

    async uploadFile(input: UploadFileInput): Promise<UploadFileOutput> {
      const opKey = input.filename ? `files-create-${input.filename}` : "files-create";
      const requestId = resolveRequestId(opKey, input, input.originalSource);
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "files.create",
        mode,
        requestId,
        payload: {
          originalSource: input.originalSource,
          filename: input.filename,
          alt: input.alt,
          contentType: input.contentType ?? "IMAGE",
        },
      })) as ShopifyFilesCreateResponse;

      if (!response?.data?.shopifyCdnUrl) {
        throw new Error("Failed to upload file: missing shopifyCdnUrl in response");
      }

      return {
        fileId: response.data.fileId,
        shopifyCdnUrl: response.data.shopifyCdnUrl,
      };
    },

    async uploadFilesBatch(
      inputs: readonly UploadFileInput[],
    ): Promise<readonly UploadFileOutput[]> {
      if (!inputs || inputs.length === 0) {
        return [];
      }
      const requestId = resolveRequestId(
        "files-bulk-create",
        inputs,
        inputs.map((input) => input.originalSource).join("\n"),
      );
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "files.bulkCreate",
        mode,
        requestId,
        payload: {
          files: inputs.map((item) => ({
            originalSource: item.originalSource,
            filename: item.filename,
            alt: item.alt,
            contentType: "IMAGE" as const,
          })),
        },
      })) as ShopifyFilesBulkCreateResponse;

      return response.data.files.map((f) => ({
        fileId: f.fileId || "",
        shopifyCdnUrl: f.shopifyCdnUrl || "",
        originalSource: f.originalSource,
      }));
    },

    async setProductMetafield(input: SetMetafieldInput): Promise<SetMetafieldOutput> {
      const fieldKey = input.key
        ? `metafields-set-${input.namespace ? `${input.namespace}-` : ""}${input.key}`
        : "metafields-set";
      // A sync prefix is shared by all variants. Scope writes to the owner while
      // preserving existing product-level IDs and deterministic retries.
      const opKey = input.ownerId && input.ownerId !== input.productId
        ? `${fieldKey}-owner-${encodeURIComponent(input.ownerId)}`
        : fieldKey;
      const requestId = resolveRequestId(opKey, input, canonicalJsonStringify(input));
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "metafields.set",
        mode,
        requestId,
        payload: {
          ownerId: input.ownerId ?? input.productId,
          productId: input.productId,
          namespace: input.namespace,
          key: input.key,
          value: input.value,
          type: input.type,
        },
      })) as ShopifyMetafieldsSetResponse;

      return {
        success: response?.data?.success ?? false,
        metafieldId: response?.data?.metafieldId ?? response?.data?.metafields?.[0]?.id,
      };
    },

    async deleteProductMetafield(input) {
      const fieldKey = `metafields-delete-${input.namespace}-${input.key}`;
      const opKey = input.ownerId && input.ownerId !== input.productId
        ? `${fieldKey}-owner-${encodeURIComponent(input.ownerId)}`
        : fieldKey;
      const requestId = resolveRequestId(
        opKey,
        input,
        canonicalJsonStringify(input),
      );
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "metafields.delete",
        mode,
        requestId,
        payload: {
          ownerId: input.ownerId ?? input.productId,
          namespace: input.namespace,
          key: input.key,
        },
      })) as ShopifyMetafieldsDeleteResponse;
      return { success: response?.data?.success ?? true };
    },
  };
}

export function createCustomizationGatewayAdapter(
  storeId: string,
  options: ShopifyGatewayAdapterOptions = {},
): CustomizationGateway {
  const runner = options.runner ?? runModuleApi;
  const mode = options.mode ?? "apply";
  const cleanStoreId = storeId.trim();
  if (!cleanStoreId) {
    throw new Error("storeId is required to create CustomizationGateway adapter.");
  }

  const getRequestId =
    options.getRequestId ??
    ((operation: string) => {
      if (options.requestId && options.requestId.trim() !== "") {
        return `${options.requestId.trim()}:${operation}`;
      }
      return `custom-${cleanStoreId}-${operation}`;
    });

  return {
    async getMetafield(input) {
      const namespace = typeof input.namespace === "string" ? input.namespace.trim() : "";
      const key = typeof input.key === "string" ? input.key.trim() : "";
      if (!namespace || !key) {
        throw new Error("namespace and key are required to get metafield.");
      }
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "metafields.get",
        mode,
        payload: {
          ownerId: input.ownerId,
          namespace,
          key,
        },
      })) as ShopifyMetafieldsGetResponse;

      return {
        id: response.data.id,
        value: response.data.value,
        namespace: response.data.namespace,
        key: response.data.key,
        type: response.data.type,
      };
    },

    async setMetafield(input) {
      const requestId = getRequestId(
        `metafields-set:${stableRequestSuffix(canonicalJsonStringify(input))}`,
        input,
      );
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "metafields.set",
        mode,
        requestId,
        payload: {
          ownerId: input.ownerId,
          namespace: input.namespace,
          key: input.key,
          value: input.value,
          type: input.type,
        },
      })) as ShopifyMetafieldsSetResponse;

      return {
        success: response.data.success,
        metafieldId: response.data.metafieldId ?? response.data.metafields?.[0]?.id,
      };
    },

    async deleteMetafield(input) {
      const ownerId = typeof input.ownerId === "string" ? input.ownerId.trim() : "";
      const namespace = typeof input.namespace === "string" ? input.namespace.trim() : "";
      const key = typeof input.key === "string" ? input.key.trim() : "";
      if (!ownerId || !namespace || !key) {
        throw new Error("ownerId, namespace, and key are required to delete metafields.");
      }
      const requestId = getRequestId(
        `metafields-delete:${stableRequestSuffix(canonicalJsonStringify({ ownerId, namespace, key }))}`,
        input,
      );
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "metafields.delete",
        mode,
        requestId,
        payload: {
          ownerId,
          namespace,
          key,
        },
      })) as ShopifyMetafieldsDeleteResponse;

      return {
        success: response?.data?.success ?? true,
      };
    },

    async deleteFiles(input) {
      const normalizedFileIds = [...input.fileIds].sort();
      const requestId = getRequestId(
        `files-delete:${stableRequestSuffix(canonicalJsonStringify(normalizedFileIds))}`,
        input,
      );
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "files.delete",
        mode,
        requestId,
        payload: {
          fileIds: input.fileIds,
        },
      })) as ShopifyFilesDeleteResponse;

      return {
        deletedFileIds: response.data.deletedFileIds,
        userErrors: response.data.userErrors?.map((u) => u.message),
      };
    },

    async queryFiles(input) {
      const response = (await runner({
        storeId: cleanStoreId,
        operation: "files.list",
        payload: {
          query: input.query,
          first: input.first,
        },
      })) as ShopifyFilesListResponse;

      return {
        files: response.data.files.map((f) => ({
          id: f.id,
          url: f.url,
          altText: f.altText,
          tags: f.tags,
          fileStatus: f.fileStatus,
        })),
      };
    },

    async getProduct(input) {
      try {
        const response = (await runner({
          storeId: cleanStoreId,
          operation: "products.get",
          payload: {
            id: input.id,
          },
        })) as ShopifyProductsGetResponse;

        if (!response.data || !response.data.product) {
          return { product: null };
        }

        return {
          product: {
            id: response.data.product.id,
            title: response.data.product.title,
            handle: response.data.product.handle,
            status: response.data.product.status,
          },
        };
      } catch (error: unknown) {
        if (isInfrastructureError(error)) {
          throw error;
        }
        const code = (error as { code?: unknown })?.code;
        if (typeof code === "string") {
          const upper = code.trim().toUpperCase();
          if (upper === "SHOPIFY_NOT_FOUND" || upper === "NOT_FOUND") {
            return { product: null };
          }
        }
        const message = (error as { message?: unknown })?.message;
        if (typeof message === "string" && /not found/i.test(message)) {
          return { product: null };
        }
        throw error;
      }
    },
  };
}
