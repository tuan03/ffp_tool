import { removeTechnicalProductTags } from "../../src/shared/product-tags";

import { executeChunkedWrite } from "../chunked-write";
import { readAllProductVariants, type ProductVariantState } from "./product-variant-pages";
import { matchEtsySyncVariants } from "./etsy-variant-matching";
import { executeProductVariantLimits } from "./variant-limits";
import { GatewayError, mapUserErrorsToGatewayError, type MutationUserErrorItem } from "../errors";
import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type { GatewayErrorCode, ProductImageSummary, ProductSummary, ProductVariantSummary, StoreConfig } from "../types";
import { executeProductsGet, mapProductNode, type RawProductNode } from "./products";
import { ensureManagedProductMetafieldDefinitions } from "./metafields-write";
import { ensureMediaPubliclyAccessible } from "./staged-uploads";
import { ensureUrlRedirect } from "./url-redirects";

const PRODUCT_CREATE_MUTATION = `
  mutation ProductCreate($product: ProductCreateInput!, $media: [CreateMediaInput!]) {
    productCreate(product: $product, media: $media) {
      product {
        id
        title
        handle
        description
        descriptionHtml
        status
        vendor
        productType
        tags
        onlineStoreUrl
        featuredImage {
          id
          url
          altText
          width
          height
        }
        images(first: 50) {
          pageInfo {
            hasNextPage
          }
          edges {
            node {
              id
              url
              altText
              width
              height
            }
          }
        }
        media(first: 50) {
          nodes {
            id
            ... on MediaImage {
              image { url altText width height }
            }
          }
        }
        seo {
          title
          description
        }
        createdAt
        updatedAt
        variants(first: 250) {
          pageInfo {
            hasNextPage
          }
          edges {
            node {
              id
              title
              price
              sku
              barcode
              inventoryQuantity
            }
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const PRODUCT_HANDLE_LOOKUP_QUERY = `
  query ProductHandleLookup($handle: String!, $query: String) {
    productByHandle(handle: $handle) {
      id
    }
    products(first: 1, query: $query) {
      edges {
        node {
          id
          handle
        }
      }
    }
  }
`;

const MAX_HANDLE_SUFFIX = 100;

const PRODUCT_VARIANTS_BULK_CREATE_MUTATION = `
  mutation ProductVariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: REMOVE_STANDALONE_VARIANT) {
      productVariants {
        id
        title
        price
        compareAtPrice
        barcode
        inventoryQuantity
        inventoryItem {
          sku
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const PRODUCT_UPDATE_MUTATION = `
  mutation ProductUpdate($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
    productUpdate(product: $product, media: $media) {
      product {
        id
        title
        handle
        description
        descriptionHtml
        status
        vendor
        productType
        tags
        onlineStoreUrl
        featuredImage {
          id
          url
          altText
          width
          height
        }
        images(first: 50) {
          pageInfo {
            hasNextPage
          }
          edges {
            node {
              id
              url
              altText
              width
              height
            }
          }
        }
        media(first: 50) {
          nodes {
            id
            ... on MediaImage {
              image { url altText width height }
            }
          }
        }
        seo {
          title
          description
        }
        createdAt
        updatedAt
        variants(first: 250) {
          pageInfo {
            hasNextPage
          }
          edges {
            node {
              id
              title
              price
              sku
              barcode
              inventoryQuantity
            }
          }
        }
      }
      userErrors {
        field
        message
      }
    }
  }
`;

const PRODUCT_DELETE_MUTATION = `
  mutation ProductDelete($input: ProductDeleteInput!) {
    productDelete(input: $input) {
      deletedProductId
      userErrors {
        field
        message
      }
    }
  }
`;

const PIPELINE_PRODUCT_STATE_QUERY = `
  query PipelineProductState($id: ID!) {
    node(id: $id) {
      ... on Product {
        options { name }
        media(first: 100) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes { id }
        }
        variants(first: 250) { nodes { id } pageInfo { hasNextPage } }
      }
    }
  }
`;

const PRODUCT_OPTIONS_CREATE_FOR_SYNC = `
  mutation ProductOptionsCreateForSync($productId: ID!, $options: [OptionCreateInput!]!) {
    productOptionsCreate(productId: $productId, options: $options, variantStrategy: LEAVE_AS_IS) {
      product { id }
      userErrors { field message }
    }
  }
`;

const PIPELINE_PRODUCT_MEDIA_QUERY = `
  query PipelineProductMedia($id: ID!, $after: String) {
    node(id: $id) {
      ... on Product {
        media(first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes { id }
        }
      }
    }
  }
`;

const PRODUCT_VARIANTS_BULK_UPDATE_FOR_SYNC = `
  mutation ProductVariantsBulkUpdateForSync($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id title price compareAtPrice barcode inventoryItem { sku } }
      userErrors { field message }
    }
  }
`;

const PRODUCT_VARIANTS_BULK_DELETE_FOR_SYNC = `
  mutation ProductVariantsBulkDeleteForSync($productId: ID!, $variantsIds: [ID!]!) {
    productVariantsBulkDelete(productId: $productId, variantsIds: $variantsIds) {
      product { id }
      userErrors { field message }
    }
  }
`;

export const FILE_UPDATE_MUTATION = `
  mutation FileUpdate($files: [FileUpdateInput!]!) {
    fileUpdate(files: $files) {
      files {
        id
        alt
      }
      userErrors {
        field
        message
      }
    }
  }
`;

export interface FileUpdateItem {
  readonly id: string;
  readonly alt?: string;
}

export interface CreateMediaInputItem {
  readonly originalSource: string;
  readonly mediaContentType: "IMAGE" | "VIDEO";
  readonly alt?: string;
}

function extractMediaInputs(
  featuredImage?: unknown,
  images?: unknown,
  media?: unknown,
): readonly CreateMediaInputItem[] {
  const mediaList: CreateMediaInputItem[] = [];
  const seenUrls = new Set<string>();

  const addMedia = (rawUrl?: unknown, rawAlt?: unknown, rawContentType?: unknown) => {
    if (typeof rawUrl !== "string") return;
    const url = rawUrl.trim();
    if (!url || seenUrls.has(url)) return;
    const alt = typeof rawAlt === "string" && rawAlt.trim() ? rawAlt.trim() : undefined;
    const mediaContentType =
      rawContentType === "VIDEO" || rawContentType === "IMAGE" ? rawContentType : "IMAGE";
    mediaList.push({
      originalSource: url,
      mediaContentType,
      ...(alt ? { alt } : {}),
    });
    seenUrls.add(url);
  };

  if (featuredImage && typeof featuredImage === "object") {
    const feat = featuredImage as Record<string, unknown>;
    const url = typeof feat.url === "string" ? feat.url : typeof feat.src === "string" ? feat.src : undefined;
    const alt = typeof feat.altText === "string" ? feat.altText : typeof feat.alt === "string" ? feat.alt : undefined;
    addMedia(url, alt);
  }

  if (Array.isArray(images)) {
    for (const img of images) {
      if (typeof img === "string") {
        addMedia(img, undefined);
      } else if (img && typeof img === "object") {
        const imgObj = img as Record<string, unknown>;
        const url =
          typeof imgObj.originalSource === "string"
            ? imgObj.originalSource
            : typeof imgObj.url === "string"
            ? imgObj.url
            : typeof imgObj.src === "string"
            ? imgObj.src
            : undefined;
        const alt = typeof imgObj.altText === "string" ? imgObj.altText : typeof imgObj.alt === "string" ? imgObj.alt : undefined;
        addMedia(url, alt);
      }
    }
  }

  if (Array.isArray(media)) {
    for (const item of media) {
      if (typeof item === "string") {
        addMedia(item, undefined);
      } else if (item && typeof item === "object") {
        const itemObj = item as Record<string, unknown>;
        const url =
          typeof itemObj.originalSource === "string"
            ? itemObj.originalSource
            : typeof itemObj.url === "string"
            ? itemObj.url
            : typeof itemObj.src === "string"
            ? itemObj.src
            : undefined;
        const alt =
          typeof itemObj.alt === "string"
            ? itemObj.alt
            : typeof itemObj.altText === "string"
            ? itemObj.altText
            : undefined;
        const contentType = itemObj.mediaContentType;
        addMedia(url, alt, contentType);
      }
    }
  }

  return mediaList;
}

async function resolveAvailableProductHandle(
  store: StoreConfig,
  client: ShopifyGraphqlClient,
  requestedHandle: string,
): Promise<string> {
  interface ProductHandleLookupResponse {
    readonly productByHandle?: { readonly id: string } | null;
    readonly products?: {
      readonly edges?: readonly {
        readonly node: {
          readonly id: string;
          readonly handle: string;
        };
      }[];
    } | null;
  }

  for (let suffix = 1; suffix <= MAX_HANDLE_SUFFIX; suffix += 1) {
    const candidate = suffix === 1 ? requestedHandle : `${requestedHandle}-${suffix}`;
    const result = await client.query<ProductHandleLookupResponse>(
      store,
      PRODUCT_HANDLE_LOOKUP_QUERY,
      { handle: candidate, query: `handle:${candidate}` },
    );
    const inUseByHandle = Boolean(result.productByHandle);
    const inUseByQuery = Boolean(
      result.products?.edges?.some((e) => e.node.handle.toLowerCase() === candidate.toLowerCase()),
    );
    if (!inUseByHandle && !inUseByQuery) {
      return candidate;
    }
  }

  throw new GatewayError(
    `Unable to allocate a unique product handle for '${requestedHandle}'`,
    "SHOPIFY_USER_ERROR",
    400,
  );
}

function collectRequestedOptionNames(product: Record<string, unknown>): Set<string> {
  const names = new Set<string>();
  if (Array.isArray(product.productOptions)) {
    for (const option of product.productOptions) {
      if (option && typeof option === "object" && typeof option.name === "string") names.add(option.name.trim());
    }
  }
  if (Array.isArray(product.variants)) {
    for (const variant of product.variants) {
      if (!variant || typeof variant !== "object" || !Array.isArray(variant.optionValues)) continue;
      for (const option of variant.optionValues) {
        if (option && typeof option === "object" && typeof option.optionName === "string") names.add(option.optionName.trim());
      }
    }
  }
  names.delete("");
  return names;
}

function requireSupportedOptionCount(names: ReadonlySet<string>): void {
  if (names.size > 3) {
    throw new GatewayError("Shopify products support at most three options. Normalize variant choices before sync.",
      "SHOPIFY_INVALID_INPUT", 400, undefined, undefined, undefined, false, { productWriteNotStarted: true });
  }
}

export async function executeProductsCreate(
  store: StoreConfig,
  client: ShopifyGraphqlClient,
  payload: unknown,
  mode: "preview" | "apply" = "apply",
  requestId?: string,
): Promise<{ product: ProductSummary }> {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const productInput = (p.product && typeof p.product === "object" ? p.product : undefined) as
    | Record<string, unknown>
    | undefined;

  if (!productInput) {
    throw new GatewayError("Product payload is required", "SHOPIFY_USER_ERROR", 400);
  }

  const title = typeof productInput.title === "string" ? productInput.title.trim() : "";
  if (!title) {
    throw new GatewayError("Product title is required", "SHOPIFY_USER_ERROR", 400);
  }
  requireSupportedOptionCount(collectRequestedOptionNames(productInput));
  if (mode === "apply" && productInput.variantIdentity === "etsy-personalization-v1") {
    const limits = await executeProductVariantLimits(store, client);
    if (collectRequestedOptionNames(productInput).size > limits.maxProductOptions ||
        (Array.isArray(productInput.variants) ? productInput.variants.length : 0) > limits.maxProductVariants) {
      throw new GatewayError("ETSY_PERSONALIZATION_LIMIT_EXCEEDED: Biến thể vượt giới hạn store; chưa gửi thay đổi.", "SHOPIFY_INVALID_INPUT", 400,
        undefined, undefined, undefined, false, { productWriteNotStarted: true });
    }
  }

  if (Array.isArray(productInput.variants)) {
    for (const v of productInput.variants as readonly Record<string, unknown>[]) {
      if (v && typeof v === "object" && "inventoryQuantity" in v && v.inventoryQuantity !== undefined) {
        throw new GatewayError(
          "inventoryQuantity is not supported by Catalog API. Use the Shopify Inventory API.",
          "SHOPIFY_INVALID_INPUT",
          400,
        );
      }
    }
  }

  if (mode === "preview") {
    const now = new Date().toISOString();
    const handle =
      typeof productInput.handle === "string" && productInput.handle.trim() !== ""
        ? productInput.handle.trim()
        : title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

    const previewVariants: ProductVariantSummary[] =
      Array.isArray(productInput.variants) && productInput.variants.length > 0
        ? (productInput.variants as readonly Record<string, unknown>[]).map((v, i) => ({
            id: `gid://shopify/ProductVariant/preview-var-${i + 1}`,
            productId: "gid://shopify/Product/preview-new",
            title:
              typeof v.title === "string"
                ? v.title
                : Array.isArray(v.optionValues)
                ? (v.optionValues as Record<string, unknown>[])
                    .map((ov) => (typeof ov.name === "string" ? ov.name : typeof ov.value === "string" ? ov.value : ""))
                    .filter(Boolean)
                    .join(" / ") || "Default Title"
                : "Default Title",
            price: typeof v.price === "string" ? v.price : "0.00",
            compareAtPrice: typeof v.compareAtPrice === "string" ? v.compareAtPrice : undefined,
            sku: typeof v.sku === "string" ? v.sku : undefined,
            barcode: typeof v.barcode === "string" ? v.barcode : undefined,
          }))
        : [
            {
              id: "gid://shopify/ProductVariant/preview-var-1",
              productId: "gid://shopify/Product/preview-new",
              title: "Default Title",
              price: "0.00",
            },
          ];

    const previewProduct: ProductSummary = {
      id: "gid://shopify/Product/preview-new",
      title,
      handle,
      description:
        typeof productInput.description === "string" ? productInput.description : undefined,
      descriptionHtml:
        typeof productInput.descriptionHtml === "string" ? productInput.descriptionHtml : undefined,
      status:
        productInput.status === "ACTIVE" || productInput.status === "ARCHIVED" || productInput.status === "DRAFT"
          ? productInput.status
          : "DRAFT",
      vendor:
        typeof productInput.vendor === "string" && productInput.vendor.trim() !== ""
          ? productInput.vendor.trim()
          : (store.storeId.split("--")[0]?.trim() || "").toUpperCase() || undefined,
      productType: typeof productInput.productType === "string" ? productInput.productType : undefined,
      tags: removeTechnicalProductTags(Array.isArray(productInput.tags) ? (productInput.tags as string[]) : []),
      onlineStoreUrl:
        typeof productInput.onlineStoreUrl === "string"
          ? productInput.onlineStoreUrl
          : typeof productInput.handle === "string" && productInput.handle.trim() !== ""
          ? `https://${store.shopDomain}/products/${productInput.handle.trim()}`
          : title
          ? `https://${store.shopDomain}/products/${title.toLowerCase().replace(/\s+/g, "-")}`
          : undefined,
      featuredImage:
        productInput.featuredImage && typeof productInput.featuredImage === "object" && typeof (productInput.featuredImage as Record<string, unknown>).url === "string" && ((productInput.featuredImage as Record<string, unknown>).url as string).trim() !== ""
          ? {
              id: typeof (productInput.featuredImage as Record<string, unknown>).id === "string" ? (productInput.featuredImage as Record<string, unknown>).id as string : undefined,
              url: ((productInput.featuredImage as Record<string, unknown>).url as string).trim(),
              altText: typeof (productInput.featuredImage as Record<string, unknown>).altText === "string" ? (productInput.featuredImage as Record<string, unknown>).altText as string : undefined,
              width: typeof (productInput.featuredImage as Record<string, unknown>).width === "number" ? (productInput.featuredImage as Record<string, unknown>).width as number : undefined,
              height: typeof (productInput.featuredImage as Record<string, unknown>).height === "number" ? (productInput.featuredImage as Record<string, unknown>).height as number : undefined,
            }
          : undefined,
      images: Array.isArray(productInput.images) || Array.isArray(productInput.media)
        ? [
            ...(Array.isArray(productInput.images) ? (productInput.images as readonly unknown[]) : []),
            ...(Array.isArray(productInput.media) ? (productInput.media as readonly unknown[]) : []),
          ]
            .map((img): ProductImageSummary | undefined => {
              if (typeof img === "string" && img.trim() !== "") {
                return { url: img.trim() };
              }
              if (img && typeof img === "object") {
                const imgObj = img as Record<string, unknown>;
                const url =
                  typeof imgObj.originalSource === "string"
                    ? imgObj.originalSource.trim()
                    : typeof imgObj.url === "string"
                    ? imgObj.url.trim()
                    : typeof imgObj.src === "string"
                    ? imgObj.src.trim()
                    : "";
                if (url) {
                  return {
                    id: typeof imgObj.id === "string" ? imgObj.id : typeof imgObj.id === "number" ? String(imgObj.id) : undefined,
                    url,
                    altText:
                      typeof imgObj.altText === "string"
                        ? imgObj.altText
                        : typeof imgObj.alt === "string"
                        ? imgObj.alt
                        : undefined,
                    width: typeof imgObj.width === "number" ? imgObj.width : undefined,
                    height: typeof imgObj.height === "number" ? imgObj.height : undefined,
                  };
                }
              }
              return undefined;
            })
            .filter((img): img is ProductImageSummary => img !== undefined)
        : undefined,
      variants: previewVariants,
      seo:
        productInput.seo && typeof productInput.seo === "object"
          ? {
              title: typeof (productInput.seo as Record<string, unknown>).title === "string" ? (productInput.seo as Record<string, unknown>).title as string : undefined,
              description: typeof (productInput.seo as Record<string, unknown>).description === "string" ? (productInput.seo as Record<string, unknown>).description as string : undefined,
            }
          : undefined,
      hasMoreVariants: false,
      hasMoreImages: false,
      createdAt: now,
      updatedAt: now,
    };

    return { product: previewProduct };
  }

  const input: Record<string, unknown> = { title };
  if (typeof productInput.handle === "string" && productInput.handle.trim() !== "") {
    input.handle = await resolveAvailableProductHandle(store, client, productInput.handle.trim());
  }
  if (typeof productInput.descriptionHtml === "string") {
    input.descriptionHtml = productInput.descriptionHtml;
  } else if (typeof productInput.description === "string") {
    input.descriptionHtml = productInput.description;
  }
  if (typeof productInput.status === "string" && productInput.status.trim() !== "") {
    input.status = productInput.status.trim();
  }
  if (typeof productInput.vendor === "string" && productInput.vendor.trim() !== "") {
    input.vendor = productInput.vendor.trim();
  } else {
    const baseStoreName = store.storeId.split("--")[0]?.trim();
    if (baseStoreName) {
      input.vendor = baseStoreName.toUpperCase();
    }
  }
  if (typeof productInput.productType === "string") {
    input.productType = productInput.productType;
  }
  if (typeof productInput.categoryId === "string" && productInput.categoryId.trim() !== "") {
    input.category = productInput.categoryId.trim();
  }
  if (Array.isArray(productInput.tags)) {
    input.tags = removeTechnicalProductTags(productInput.tags.filter((tag): tag is string => typeof tag === "string"));
  }
  const rawCollections = productInput.collectionsToJoin ?? productInput.collectionIds;
  if (Array.isArray(rawCollections)) {
    const validColIds = (rawCollections as unknown[])
      .filter((c): c is string => typeof c === "string" && c.trim() !== "")
      .map((c) => c.trim());
    if (validColIds.length > 0) {
      input.collectionsToJoin = validColIds;
    }
  }
  if (productInput.seo && typeof productInput.seo === "object") {
    const seoObj = productInput.seo as Record<string, unknown>;
    const seo: Record<string, unknown> = {};
    if (typeof seoObj.title === "string") seo.title = seoObj.title;
    if (typeof seoObj.description === "string") seo.description = seoObj.description;
    if (Object.keys(seo).length > 0) {
      input.seo = seo;
    }
  }

  if (Array.isArray(productInput.metafields) && productInput.metafields.length > 0) {
    const validMetafields = (productInput.metafields as readonly Record<string, unknown>[])
      .filter((m) => m && typeof m === "object")
      .map((m) => {
        const namespace = typeof m.namespace === "string" && m.namespace.trim() !== "" ? m.namespace.trim() : "custom";
        const key = typeof m.key === "string" ? m.key.trim() : "";
        let valStr: string;
        if (typeof m.value === "string") {
          valStr = m.value;
        } else if (typeof m.value === "object" && m.value !== null) {
          valStr = JSON.stringify(m.value);
        } else if (m.value !== undefined && m.value !== null) {
          valStr = String(m.value);
        } else {
          valStr = "";
        }
        const type = typeof m.type === "string" && m.type.trim() !== "" ? m.type.trim() : "single_line_text_field";
        return { namespace, key, value: valStr, type };
      })
      .filter((m) => m.key !== "");
    if (validMetafields.length > 0) {
      input.metafields = validMetafields;
    }
  }

  if (Array.isArray(productInput.productOptions) && productInput.productOptions.length > 0) {
    input.productOptions = (productInput.productOptions as readonly { name: string; values?: unknown[] }[]).map((opt) => ({
      name: opt.name,
      values: Array.isArray(opt.values)
        ? opt.values.map((v) => (typeof v === "string" ? { name: v } : { name: (v as { name: string }).name }))
        : [],
    }));
  } else if (Array.isArray(productInput.variants) && productInput.variants.length > 0) {
    const optionMap = new Map<string, Set<string>>();
    for (const v of productInput.variants as readonly Record<string, unknown>[]) {
      if (Array.isArray(v.optionValues)) {
        for (const ov of v.optionValues as readonly Record<string, unknown>[]) {
          const optName =
            typeof ov.optionName === "string" && ov.optionName.trim() !== ""
              ? ov.optionName.trim()
              : "Title";
          const valName =
            typeof ov.name === "string" && ov.name.trim() !== ""
              ? ov.name.trim()
              : typeof ov.value === "string" && ov.value.trim() !== ""
              ? ov.value.trim()
              : undefined;
          if (valName) {
            if (!optionMap.has(optName)) {
              optionMap.set(optName, new Set());
            }
            optionMap.get(optName)!.add(valName);
          }
        }
      }
    }
    if (optionMap.size > 0 && !(optionMap.size === 1 && optionMap.has("Title"))) {
      input.productOptions = Array.from(optionMap.entries()).map(([name, valSet]) => ({
        name,
        values: Array.from(valSet).map((val) => ({ name: val })),
      }));
    }
  }

  interface ProductCreateResponse {
    readonly productCreate: {
      readonly product: RawProductNode | null;
      readonly userErrors: readonly MutationUserErrorItem[];
    };
  }

  const rawMediaList = extractMediaInputs(productInput.featuredImage, productInput.images, productInput.media);
  if (rawMediaList.length > 250) {
    throw new GatewayError(
      `Product media items cannot exceed 250 per productCreate mutation (received ${rawMediaList.length})`,
      "SHOPIFY_INVALID_INPUT",
      400,
    );
  }

  const { mediaList, urlMap } = mode === "apply"
    ? await ensureMediaPubliclyAccessible(store, client, rawMediaList, { requestId })
    : { mediaList: rawMediaList, urlMap: new Map<string, string>() };

  if (mediaList.length > 250) {
    throw new GatewayError(
      `Product media items cannot exceed 250 per productCreate mutation (received ${mediaList.length})`,
      "SHOPIFY_INVALID_INPUT",
      400,
    );
  }

  const createVariables: Record<string, unknown> = { product: input };
  if (mediaList.length > 0) {
    createVariables.media = mediaList;
  }

  const raw = await client.query<ProductCreateResponse>(
    store,
    PRODUCT_CREATE_MUTATION,
    createVariables,
    { isWrite: true, requestId },
  );

  if (raw.productCreate.userErrors && raw.productCreate.userErrors.length > 0) {
    const rejection = mapUserErrorsToGatewayError(raw.productCreate.userErrors);
    if (raw.productCreate.product) {
      throw new GatewayError(rejection.message, "SHOPIFY_PARTIAL_WRITE", 409, undefined, rejection, rejection.fields,
        false, { createdProductId: raw.productCreate.product.id, reconciliationRequired: true }, true);
    }
    throw new GatewayError(rejection.message, rejection.code, rejection.httpStatus, undefined, rejection, rejection.fields,
      false, { productWriteNotStarted: true });
  }

  if (!raw.productCreate.product) {
    throw new GatewayError("Product creation returned no confirmed result; reconcile before retrying.", "SHOPIFY_UNKNOWN_WRITE_STATE", 409);
  }

  const product = mapProductNode(raw.productCreate.product);

  // If public input contains variants (>= 1), create variants via productVariantsBulkCreate
  // with strategy: REMOVE_STANDALONE_VARIANT so the initial default standalone variant is deleted
  if (Array.isArray(productInput.variants) && productInput.variants.length >= 1) {
    const allVariants = productInput.variants as readonly Record<string, unknown>[];
    const variantsInput = allVariants.map((v) => {
      const vInput: Record<string, unknown> = {};
      if (v.price !== undefined) vInput.price = v.price;
      if (v.compareAtPrice !== undefined) vInput.compareAtPrice = v.compareAtPrice;
      if (v.barcode !== undefined) vInput.barcode = v.barcode;
      const isTracked = v.inventoryTracked === true;
      vInput.inventoryItem = {
        sku: typeof v.sku === "string" ? v.sku : undefined,
        tracked: isTracked,
      };
      vInput.inventoryPolicy = isTracked ? "DENY" : "CONTINUE";
      if (typeof v.mediaUrl === "string" && v.mediaUrl.trim()) {
        const rawMed = v.mediaUrl.trim();
        const resolvedMed = urlMap.get(rawMed) ?? rawMed;
        vInput.mediaSrc = [resolvedMed];
      }
      if (Array.isArray(v.optionValues)) {
        vInput.optionValues = (v.optionValues as readonly Record<string, unknown>[]).map((ov) => {
          const optVal: Record<string, unknown> = {};
          if (typeof ov.optionName === "string") optVal.optionName = ov.optionName;
          if (typeof ov.name === "string") {
            optVal.name = ov.name;
          } else if (typeof ov.value === "string") {
            optVal.name = ov.value;
          }
          if (typeof ov.optionId === "string") optVal.optionId = ov.optionId;
          if (typeof ov.id === "string") optVal.id = ov.id;
          return optVal;
        });
      } else if (typeof v.title === "string" && v.title.trim() !== "") {
        vInput.optionValues = [{ optionName: "Title", name: v.title.trim() }];
      }
      return vInput;
    });

    interface ProductVariantsBulkCreateResponse {
      readonly productVariantsBulkCreate: {
        readonly productVariants: readonly {
          readonly id: string;
          readonly title: string;
          readonly price: string;
          readonly compareAtPrice?: string | null;
          readonly barcode?: string | null;
          readonly inventoryQuantity?: number | null;
          readonly inventoryItem?: { readonly sku?: string | null } | null;
        }[] | null;
        readonly userErrors: readonly MutationUserErrorItem[];
      };
    }

    try {
      const chunkedResult = await executeChunkedWrite<Record<string, unknown>, ProductVariantSummary[]>({
        items: variantsInput,
        chunkSize: 250,
        operationName: "products.create:variants",
        executeChunk: async (chunk, chunkIndex) => {
          const chunkRequestId = requestId ? `${requestId}:variants:${chunkIndex}` : undefined;
          const extraRaw = await client.query<ProductVariantsBulkCreateResponse>(
            store,
            PRODUCT_VARIANTS_BULK_CREATE_MUTATION,
            { productId: product.id, variants: chunk },
            { isWrite: true, requestId: chunkRequestId },
          );

          const createdNodes = extraRaw.productVariantsBulkCreate.productVariants ?? [];
          const userErrors = extraRaw.productVariantsBulkCreate.userErrors ?? [];

          const chunkVariants: ProductVariantSummary[] = [];
          for (const node of createdNodes) {
            chunkVariants.push({
              id: node.id,
              productId: product.id,
              title: node.title,
              price: node.price,
              compareAtPrice: node.compareAtPrice ?? undefined,
              barcode: node.barcode ?? undefined,
              sku: node.inventoryItem?.sku ?? undefined,
              inventoryQuantity: node.inventoryQuantity ?? undefined,
            });
          }

          if (userErrors.length > 0) {
            if (chunkVariants.length > 0) {
              const createdVariantIds = chunkVariants.map((v) => v.id);
              const errMsg = `Shopify productVariantsBulkCreate partially created ${chunkVariants.length} variant(s) but failed with user errors: ${userErrors.map((e) => e.message).join(", ")}`;
              throw new GatewayError(
                errMsg,
                "SHOPIFY_PARTIAL_WRITE",
                409,
                undefined,
                undefined,
                userErrors.flatMap((e) => (e.field ? [...e.field] : [])),
                false,
                {
                  createdProductId: product.id,
                  createdVariantIds,
                  completedChunks: chunkIndex,
                  totalChunks: Math.ceil(variantsInput.length / 250),
                  failedChunkIndex: chunkIndex,
                  causeCode: "SHOPIFY_USER_ERROR",
                  userErrors,
                  reconciliationRequired: true,
                },
                true,
              );
            }
            throw mapUserErrorsToGatewayError(userErrors);
          }

          return chunkVariants;
        },
        extractCompletedDetails: (completedResults) => {
          const allCreated = completedResults.flat();
          return {
            createdProductId: product.id,
            createdVariantIds: allCreated.map((v) => v.id),
            completedCount: allCreated.length,
          };
        },
      });

      const mappedVariants = chunkedResult.chunkResults.flat();
      return {
        product: {
          ...product,
          variants: mappedVariants,
        },
      };
    } catch (err: unknown) {
      if (err instanceof GatewayError && err.code === "SHOPIFY_PARTIAL_WRITE") {
        const details = {
          createdProductId: product.id,
          createdVariantIds: [],
          completedChunks: 0,
          totalChunks: Math.ceil(variantsInput.length / 250),
          failedChunkIndex: 0,
          causeCode: "SHOPIFY_USER_ERROR",
          ...err.details,
          reconciliationRequired: true,
        };
        throw new GatewayError(
          err.message,
          "SHOPIFY_PARTIAL_WRITE",
          409,
          err.retryAfterSeconds,
          err.cause,
          err.fields,
          false,
          details,
          true,
        );
      }

      const causeCode =
        err instanceof GatewayError
          ? err.code
          : err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "string"
          ? (err as { code: string }).code
          : "UNKNOWN_ERROR";
      const isAmbiguous = causeCode === "SHOPIFY_UNKNOWN_WRITE_STATE";
      const errMsg = err instanceof Error ? err.message : String(err);
      const fields = err instanceof GatewayError ? err.fields : undefined;
      const errDetails = err instanceof GatewayError && err.details ? err.details : {};
      const createdVariantIds = Array.isArray(errDetails.createdVariantIds)
        ? (errDetails.createdVariantIds as string[])
        : [];

      throw new GatewayError(
        `Product created (${product.id}) but failed to create variants: ${errMsg}`,
        "SHOPIFY_PARTIAL_WRITE",
        409,
        undefined,
        err,
        fields,
        false,
        {
          createdProductId: product.id,
          createdVariantIds,
          completedChunks: 0,
          totalChunks: Math.ceil(variantsInput.length / 250),
          failedChunkIndex: 0,
          causeCode,
          ...(isAmbiguous ? { ambiguousChunkIndex: 0 } : {}),
          reconciliationRequired: true,
        },
        true,
      );
    }
  }

  return { product };
}

export async function executeProductsUpdate(
  store: StoreConfig,
  client: ShopifyGraphqlClient,
  payload: unknown,
  mode: "preview" | "apply" = "apply",
  requestId?: string,
): Promise<{ product: ProductSummary }> {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const id = typeof p.id === "string" ? p.id.trim() : "";
  if (!id) {
    throw new GatewayError("Product id is required", "SHOPIFY_USER_ERROR", 400);
  }

  const productPatch = (p.product && typeof p.product === "object" ? p.product : undefined) as
    | Record<string, unknown>
    | undefined;
  if (!productPatch) {
    throw new GatewayError("Product patch object is required", "SHOPIFY_USER_ERROR", 400);
  }
  requireSupportedOptionCount(collectRequestedOptionNames(productPatch));
  if (mode === "apply" && productPatch.variantIdentity === "etsy-personalization-v1") {
    const limits = await executeProductVariantLimits(store, client);
    if (collectRequestedOptionNames(productPatch).size > limits.maxProductOptions ||
        (Array.isArray(productPatch.variants) ? productPatch.variants.length : 0) > limits.maxProductVariants) {
      throw new GatewayError("Etsy personalization vượt giới hạn biến thể của store.", "SHOPIFY_INVALID_INPUT", 400);
    }
  }

  const force = p.force === true || productPatch.force === true;
  const expectedUpdatedAt =
    typeof p.expectedUpdatedAt === "string" && p.expectedUpdatedAt.trim() !== ""
      ? p.expectedUpdatedAt.trim()
      : typeof productPatch.expectedUpdatedAt === "string" && productPatch.expectedUpdatedAt.trim() !== ""
      ? productPatch.expectedUpdatedAt.trim()
      : undefined;

  let currentProductSummary: ProductSummary | null = null;
  if (mode === "apply") {
    const shouldFetchCurrent =
      (!force && expectedUpdatedAt !== undefined) ||
      (typeof productPatch.handle === "string" && productPatch.handle.trim() !== "");
    if (shouldFetchCurrent) {
      try {
        const currentRes = await executeProductsGet(store, client, { id });
        currentProductSummary = currentRes.product;
      } catch (getErr: unknown) {
        // A requested version guard must fail closed when the source cannot be read.
        if (!force && expectedUpdatedAt) {
          throw new GatewayError("Cannot verify the current product version; no update was sent.", "SHOPIFY_VERSION_CONFLICT", 409, undefined, getErr);
        }
        if (getErr instanceof GatewayError && getErr.code === "SHOPIFY_NOT_FOUND") {
          throw getErr;
        }
      }

      if (!force && expectedUpdatedAt && !currentProductSummary?.updatedAt) {
        throw new GatewayError("Cannot verify the current product version; no update was sent.", "SHOPIFY_VERSION_CONFLICT", 409);
      }

      if (
        !force &&
        expectedUpdatedAt &&
        currentProductSummary &&
        currentProductSummary.updatedAt &&
        currentProductSummary.updatedAt !== expectedUpdatedAt
      ) {
        throw new GatewayError(
          `Shopify product version conflict: product was modified at ${currentProductSummary.updatedAt}, but update was requested for version at ${expectedUpdatedAt}.`,
          "SHOPIFY_VERSION_CONFLICT",
          409,
          undefined,
          undefined,
          undefined,
          false,
          {
            code: "SHOPIFY_VERSION_CONFLICT",
            productId: id,
            sourceShopifyUpdatedAt: expectedUpdatedAt,
            currentShopifyUpdatedAt: currentProductSummary.updatedAt,
            currentProduct: {
              title: currentProductSummary.title,
              handle: currentProductSummary.handle,
              descriptionHtml: currentProductSummary.descriptionHtml,
              seo: currentProductSummary.seo,
            },
          },
        );
      }
    }
  }

  if (mode === "preview") {
    const now = new Date().toISOString();
    const previewProduct: ProductSummary = {
      id,
      title: typeof productPatch.title === "string" ? productPatch.title : "Preview Product",
      handle: typeof productPatch.handle === "string" ? productPatch.handle : "preview-product",
      description:
        typeof productPatch.description === "string" ? productPatch.description : undefined,
      descriptionHtml:
        typeof productPatch.descriptionHtml === "string" ? productPatch.descriptionHtml : undefined,
      status:
        productPatch.status === "ACTIVE" || productPatch.status === "ARCHIVED" || productPatch.status === "DRAFT"
          ? productPatch.status
          : "ACTIVE",
      vendor: typeof productPatch.vendor === "string" ? productPatch.vendor : undefined,
      productType: typeof productPatch.productType === "string" ? productPatch.productType : undefined,
      tags: removeTechnicalProductTags(Array.isArray(productPatch.tags) ? (productPatch.tags as string[]) : []),
      onlineStoreUrl:
        typeof productPatch.onlineStoreUrl === "string"
          ? productPatch.onlineStoreUrl
          : typeof productPatch.handle === "string" && productPatch.handle.trim() !== ""
          ? `https://${store.shopDomain}/products/${productPatch.handle.trim()}`
          : undefined,
      featuredImage:
        productPatch.featuredImage && typeof productPatch.featuredImage === "object"
          ? (() => {
              const feat = productPatch.featuredImage as Record<string, unknown>;
              const url = typeof feat.url === "string" ? feat.url.trim() : typeof feat.src === "string" ? feat.src.trim() : "";
              const rawId = typeof feat.id === "string" && feat.id.trim() !== "" ? feat.id.trim() : typeof feat.id === "number" ? String(feat.id) : undefined;
              if (!url && !rawId) return undefined;
              const alt = typeof feat.altText === "string" ? feat.altText : typeof feat.alt === "string" ? feat.alt : feat.altText === null || feat.alt === null ? "" : undefined;
              return {
                id: rawId,
                url: url || "",
                altText: alt,
                width: typeof feat.width === "number" ? feat.width : undefined,
                height: typeof feat.height === "number" ? feat.height : undefined,
              };
            })()
          : undefined,
      images: Array.isArray(productPatch.images)
        ? (productPatch.images as readonly unknown[])
            .map((img): ProductImageSummary | undefined => {
              if (typeof img === "string" && img.trim() !== "") {
                return { url: img.trim() };
              }
              if (img && typeof img === "object") {
                const imgObj = img as Record<string, unknown>;
                const url = typeof imgObj.url === "string" ? imgObj.url.trim() : typeof imgObj.src === "string" ? imgObj.src.trim() : "";
                const rawId = typeof imgObj.id === "string" && imgObj.id.trim() !== "" ? imgObj.id.trim() : typeof imgObj.id === "number" ? String(imgObj.id) : undefined;
                if (!url && !rawId) return undefined;
                const alt = typeof imgObj.altText === "string" ? imgObj.altText : typeof imgObj.alt === "string" ? imgObj.alt : imgObj.altText === null || imgObj.alt === null ? "" : undefined;
                return {
                  id: rawId,
                  url: url || "",
                  altText: alt,
                  width: typeof imgObj.width === "number" ? imgObj.width : undefined,
                  height: typeof imgObj.height === "number" ? imgObj.height : undefined,
                };
              }
              return undefined;
            })
            .filter((img): img is ProductImageSummary => img !== undefined)
        : undefined,
      variants: [],
      seo:
        productPatch.seo && typeof productPatch.seo === "object"
          ? {
              title: typeof (productPatch.seo as Record<string, unknown>).title === "string" ? (productPatch.seo as Record<string, unknown>).title as string : undefined,
              description: typeof (productPatch.seo as Record<string, unknown>).description === "string" ? (productPatch.seo as Record<string, unknown>).description as string : undefined,
            }
          : undefined,
      hasMoreVariants: false,
      hasMoreImages: false,
      createdAt: now,
      updatedAt: now,
    };
    return { product: previewProduct };
  }

  const desiredVariants = Array.isArray(productPatch.variants)
    ? productPatch.variants as readonly Record<string, unknown>[]
    : undefined;
  const requestedVariantIdsToManage = Array.isArray(productPatch.variantIdsToManage)
    ? productPatch.variantIdsToManage.filter((value): value is string => typeof value === "string" && value.trim() !== "")
    : undefined;
  const requestedMediaIdsToDelete = Array.isArray(productPatch.mediaIdsToDelete)
    ? productPatch.mediaIdsToDelete.filter((value): value is string => typeof value === "string" && value.trim() !== "")
    : [];
  const shouldReplaceMedia = productPatch.replaceMedia === true || requestedMediaIdsToDelete.length > 0;
  let existingVariantIds: string[] = [];
  let existingVariantStates: ProductVariantState[] = [];
  let etsyVariantMatch: ReturnType<typeof matchEtsySyncVariants> | undefined;
  let existingMediaIds: string[] = [];
  let existingOptionNames = new Set<string>();
  if (desiredVariants !== undefined || shouldReplaceMedia) {
    interface PipelineProductStateResponse {
      readonly node: {
        readonly options?: readonly { readonly name: string }[];
        readonly media?: {
          readonly pageInfo?: { readonly hasNextPage: boolean; readonly endCursor?: string | null };
          readonly nodes?: readonly { readonly id: string }[];
        };
        readonly variants?: { readonly nodes?: readonly { readonly id: string }[]; readonly pageInfo?: { readonly hasNextPage: boolean } };
      } | null;
    }
    const state = await client.query<PipelineProductStateResponse>(
      store,
      PIPELINE_PRODUCT_STATE_QUERY,
      { id },
      { isWrite: false },
    );
    existingOptionNames = new Set(
      state.node?.options?.map((option) => option.name.trim()).filter(Boolean) ?? [],
    );
    const desiredOptionNames = collectRequestedOptionNames(productPatch);
    // Shopify replaces the standalone default Title when creating real options.
    const retainedOptionNames = existingOptionNames.size === 1 && existingOptionNames.has("Title") && !desiredOptionNames.has("Title")
      ? [] : [...existingOptionNames];
    requireSupportedOptionCount(new Set([...retainedOptionNames, ...desiredOptionNames]));
    existingVariantIds = state.node?.variants?.nodes?.map((variant) => variant.id) ?? [];
    if (state.node?.variants?.pageInfo?.hasNextPage || productPatch.variantIdentity === "etsy-personalization-v1") {
      existingVariantStates = await readAllProductVariants(store, client, id);
      existingVariantIds = existingVariantStates.map(variant => variant.id);
    }
    if (desiredVariants && productPatch.variantIdentity === "etsy-personalization-v1") {
      etsyVariantMatch = matchEtsySyncVariants(desiredVariants, existingVariantStates, requestedVariantIdsToManage ?? []);
      const limits = await executeProductVariantLimits(store, client);
      if (existingVariantIds.length - etsyVariantMatch.deletes.length + etsyVariantMatch.creates.length > limits.maxProductVariants) {
        throw new GatewayError("Etsy personalization vượt giới hạn khi giữ các biến thể ngoài FFP.", "SHOPIFY_INVALID_INPUT", 400);
      }
    }
    if (requestedMediaIdsToDelete.length > 0) {
      existingMediaIds = requestedMediaIdsToDelete;
    } else {
      const mediaIds = [...(state.node?.media?.nodes?.map((media) => media.id) ?? [])];
      let hasNextPage = state.node?.media?.pageInfo?.hasNextPage ?? false;
      let cursor = state.node?.media?.pageInfo?.endCursor;

      while (hasNextPage && cursor) {
        interface MediaPageResponse {
          readonly node: {
            readonly media?: {
              readonly pageInfo?: { readonly hasNextPage: boolean; readonly endCursor?: string | null };
              readonly nodes?: readonly { readonly id: string }[];
            };
          } | null;
        }
        const nextPage = await client.query<MediaPageResponse>(
          store,
          PIPELINE_PRODUCT_MEDIA_QUERY,
          { id, after: cursor },
          { isWrite: false },
        );
        if (!nextPage?.node?.media) {
          break;
        }
        const nextNodes = nextPage.node.media.nodes ?? [];
        for (const m of nextNodes) {
          mediaIds.push(m.id);
        }
        const nextCursor = nextPage.node.media.pageInfo?.endCursor;
        if (!nextCursor || nextCursor === cursor) {
          break;
        }
        cursor = nextCursor;
        hasNextPage = nextPage.node.media.pageInfo?.hasNextPage ?? false;
      }
      existingMediaIds = mediaIds;
    }
  }

  const input: Record<string, unknown> = { id };
  if (typeof productPatch.title === "string") {
    input.title = productPatch.title;
  }
  if (typeof productPatch.handle === "string") {
    input.handle = productPatch.handle;
  }
  if (typeof productPatch.descriptionHtml === "string") {
    input.descriptionHtml = productPatch.descriptionHtml;
  } else if (typeof productPatch.description === "string") {
    input.descriptionHtml = productPatch.description;
  }
  if (typeof productPatch.status === "string") {
    input.status = productPatch.status;
  }
  if (typeof productPatch.vendor === "string") {
    input.vendor = productPatch.vendor;
  }
  if (typeof productPatch.productType === "string") {
    input.productType = productPatch.productType;
  }
  if (typeof productPatch.categoryId === "string" && productPatch.categoryId.trim() !== "") {
    input.category = productPatch.categoryId.trim();
  }
  if (Array.isArray(productPatch.tags)) {
    input.tags = removeTechnicalProductTags(productPatch.tags.filter((tag): tag is string => typeof tag === "string"));
  }
  if (productPatch.seo && typeof productPatch.seo === "object") {
    const seoObj = productPatch.seo as Record<string, unknown>;
    const seo: Record<string, unknown> = {};
    if (typeof seoObj.title === "string") seo.title = seoObj.title;
    if (typeof seoObj.description === "string") seo.description = seoObj.description;
    if (Object.keys(seo).length > 0) {
      input.seo = seo;
    }
  }

  if (productPatch.metafields !== undefined) {
    if (!Array.isArray(productPatch.metafields)) {
      throw new GatewayError("Product metafields must be an array", "SHOPIFY_INVALID_INPUT", 400);
    }
    input.metafields = productPatch.metafields.map((metafield: unknown) => {
      if (!metafield || typeof metafield !== "object") {
        throw new GatewayError("Invalid product metafield", "SHOPIFY_INVALID_INPUT", 400);
      }
      const candidate = metafield as Record<string, unknown>;
      const hasId = typeof candidate.id === "string" && /^gid:\/\/shopify\/Metafield\/\d+$/.test(candidate.id);
      const hasKey = typeof candidate.namespace === "string" && candidate.namespace.trim() !== "" &&
        typeof candidate.key === "string" && candidate.key.trim() !== "";
      if ((!hasId && !hasKey) || typeof candidate.value !== "string" ||
        (candidate.type !== undefined && (typeof candidate.type !== "string" || candidate.type.trim() === ""))) {
        throw new GatewayError("Invalid product metafield input", "SHOPIFY_INVALID_INPUT", 400);
      }
      return { ...(hasId ? { id: candidate.id } : {}),
        ...(hasKey ? { namespace: String(candidate.namespace).trim(), key: String(candidate.key).trim() } : {}),
        ...(candidate.type !== undefined ? { type: candidate.type } : {}), value: candidate.value };
    });
  }

  const fileUpdateList: FileUpdateItem[] = [];
  const mediaList: CreateMediaInputItem[] = [];
  const seenFileIds = new Set<string>();
  const seenMediaUrls = new Set<string>();

  const processImageEntry = (img: unknown) => {
    if (!img) return;
    if (typeof img === "string") {
      const url = img.trim();
      if (url && !seenMediaUrls.has(url)) {
        seenMediaUrls.add(url);
        mediaList.push({
          originalSource: url,
          mediaContentType: "IMAGE",
        });
      }
      return;
    }
    if (typeof img === "object") {
      const imgObj = img as Record<string, unknown>;
      const rawId =
        typeof imgObj.id === "string" && imgObj.id.trim() !== ""
          ? imgObj.id.trim()
          : typeof imgObj.id === "number"
          ? String(imgObj.id)
          : undefined;
      const rawUrl =
        typeof imgObj.originalSource === "string" && imgObj.originalSource.trim() !== ""
          ? imgObj.originalSource.trim()
          : typeof imgObj.url === "string" && imgObj.url.trim() !== ""
          ? imgObj.url.trim()
          : typeof imgObj.src === "string" && imgObj.src.trim() !== ""
          ? imgObj.src.trim()
          : undefined;
      const rawAlt =
        typeof imgObj.altText === "string"
          ? imgObj.altText
          : typeof imgObj.alt === "string"
          ? imgObj.alt
          : imgObj.altText === null || imgObj.alt === null
          ? ""
          : undefined;

      if (rawId) {
        // a) Existing images with id: Update alt text using fileUpdate mutation
        if (!seenFileIds.has(rawId)) {
          seenFileIds.add(rawId);
          if (rawAlt !== undefined) {
            fileUpdateList.push({ id: rawId, alt: rawAlt });
          }
        }
      } else if (rawUrl) {
        // b) New images (having url but no existing id): Append as new media in productUpdate
        if (!seenMediaUrls.has(rawUrl)) {
          seenMediaUrls.add(rawUrl);
          const rawContentType =
            imgObj.mediaContentType === "VIDEO" || imgObj.mediaContentType === "IMAGE"
              ? imgObj.mediaContentType
              : "IMAGE";
          mediaList.push({
            originalSource: rawUrl,
            mediaContentType: rawContentType,
            ...(rawAlt !== undefined && rawAlt.trim() ? { alt: rawAlt.trim() } : {}),
          });
        }
      }
    }
  };

  processImageEntry(productPatch.featuredImage);
  if (Array.isArray(productPatch.images)) {
    for (const img of productPatch.images) {
      processImageEntry(img);
    }
  }
  if (Array.isArray(productPatch.media)) {
    for (const item of productPatch.media) {
      processImageEntry(item);
    }
  }

  interface ProductUpdateResponse {
    readonly productUpdate: {
      readonly product: RawProductNode | null;
      readonly userErrors: readonly MutationUserErrorItem[];
    };
  }

  if (Array.isArray(input.metafields)) {
    await ensureManagedProductMetafieldDefinitions({ store, client, requestId,
      metafields: input.metafields.map((field: { readonly namespace?: string; readonly key?: string }) => ({ ...field, ownerId: id })) });
  }

  const { mediaList: finalMediaList } = mode === "apply"
    ? await ensureMediaPubliclyAccessible(store, client, mediaList, { requestId })
    : { mediaList };

  const updateVariables: Record<string, unknown> = { product: input };
  if (finalMediaList.length > 0) {
    updateVariables.media = finalMediaList;
  }

  const raw = await client.query<ProductUpdateResponse>(
    store,
    PRODUCT_UPDATE_MUTATION,
    updateVariables,
    { isWrite: true, requestId },
  );

  if (raw.productUpdate.userErrors && raw.productUpdate.userErrors.length > 0) {
    throw mapUserErrorsToGatewayError(raw.productUpdate.userErrors);
  }

  if (!raw.productUpdate.product) {
    throw new GatewayError(`Failed to update product ${id}`, "SHOPIFY_USER_ERROR", 400);
  }

  const oldHandle = currentProductSummary?.handle;
  const newHandle = raw.productUpdate.product.handle;
  if (oldHandle && newHandle && oldHandle !== newHandle) {
    try {
      await ensureUrlRedirect(client, store, oldHandle, newHandle);
    } catch (redirectError: unknown) {
      const msg = redirectError instanceof Error ? redirectError.message : String(redirectError);
      console.warn(`[URL Redirect] Non-fatal redirect failure from ${oldHandle} to ${newHandle}: ${msg}`);
    }
  }

  if (shouldReplaceMedia && existingMediaIds.length > 0) {
    interface FileUpdateReferencesResponse {
      readonly fileUpdate: {
        readonly files?: readonly { readonly id: string }[];
        readonly userErrors: readonly MutationUserErrorItem[];
      };
    }
    for (let i = 0; i < existingMediaIds.length; i += 250) {
      const chunk = existingMediaIds.slice(i, i + 250);
      const chunkReqId = requestId
        ? (existingMediaIds.length > 250 ? `${requestId}:media-unlink:${Math.floor(i / 250)}` : `${requestId}:media-unlink`)
        : undefined;
      try {
        const updateResult = await client.query<FileUpdateReferencesResponse>(
          store,
          FILE_UPDATE_MUTATION,
          {
            files: chunk.map((mediaId) => ({
              id: mediaId,
              referencesToRemove: [id],
            })),
          },
          { isWrite: true, requestId: chunkReqId },
        );
        if (updateResult.fileUpdate?.userErrors && updateResult.fileUpdate.userErrors.length > 0) {
          throw mapUserErrorsToGatewayError(updateResult.fileUpdate.userErrors);
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        throw new GatewayError(
          `Product updated (${id}) but failed to replace product media: ${message}`,
          "SHOPIFY_PARTIAL_WRITE",
          409,
          undefined,
          error,
          error instanceof GatewayError ? error.fields : undefined,
          false,
          { updatedProductId: id, reconciliationRequired: true },
          true,
        );
      }
    }
  }

  if (fileUpdateList.length > 0) {
    interface FileUpdateResponse {
      readonly fileUpdate: {
        readonly files: readonly { readonly id: string; readonly alt?: string | null }[] | null;
        readonly userErrors: readonly MutationUserErrorItem[];
      } | null;
    }

    try {
      const rawFileUpdate = await client.query<FileUpdateResponse>(
        store,
        FILE_UPDATE_MUTATION,
        { files: fileUpdateList },
        { isWrite: true, requestId: requestId ? `${requestId}:file-update` : undefined },
      );

      if (!rawFileUpdate || !rawFileUpdate.fileUpdate || (rawFileUpdate.fileUpdate.userErrors && rawFileUpdate.fileUpdate.userErrors.length > 0)) {
        const userErrors = rawFileUpdate?.fileUpdate?.userErrors ?? [];
        const errMsg = userErrors.length > 0 ? userErrors.map((e) => e.message).join("; ") : "fileUpdate returned no data";
        const fields = userErrors.flatMap((e) => (e.field ? [...e.field] : []));
        throw new GatewayError(
          `Product updated (${id}) but failed to update image files: ${errMsg}`,
          "SHOPIFY_PARTIAL_WRITE",
          409,
          undefined,
          undefined,
          fields.length > 0 ? fields : undefined,
          false,
          { updatedProductId: id, reconciliationRequired: true },
          true,
        );
      }
    } catch (err: unknown) {
      if (err instanceof GatewayError && err.code === "SHOPIFY_PARTIAL_WRITE") {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const fields = err instanceof GatewayError ? err.fields : undefined;
      throw new GatewayError(
        `Product updated (${id}) but failed to update image files: ${errMsg}`,
        "SHOPIFY_PARTIAL_WRITE",
        409,
        undefined,
        err,
        fields,
        false,
        { updatedProductId: id, reconciliationRequired: true },
        true,
      );
    }
  }

  let synchronizedVariants: ProductVariantSummary[] | undefined;
  if (desiredVariants !== undefined) {
    try {
    const desiredOptions = new Map<string, Set<string>>();
    for (const variant of desiredVariants) {
      if (!Array.isArray(variant.optionValues)) continue;
      for (const rawOptionValue of variant.optionValues as readonly Record<string, unknown>[]) {
        const optionName = typeof rawOptionValue.optionName === "string" ? rawOptionValue.optionName.trim() : "";
        const valueName = typeof rawOptionValue.name === "string" ? rawOptionValue.name.trim() : "";
        if (!optionName || !valueName) continue;
        const values = desiredOptions.get(optionName) ?? new Set<string>();
        values.add(valueName);
        desiredOptions.set(optionName, values);
      }
    }
    const missingOptions = [...desiredOptions.entries()]
      .filter(([optionName]) => !existingOptionNames.has(optionName))
      .map(([name, values]) => ({ name, values: [...values].map((value) => ({ name: value })) }));
    if (missingOptions.length > 0) {
      interface ProductOptionsCreateResponse {
        readonly productOptionsCreate: {
          readonly product: { readonly id: string } | null;
          readonly userErrors: readonly MutationUserErrorItem[];
        };
      }
      const createdOptions = await client.query<ProductOptionsCreateResponse>(
        store,
        PRODUCT_OPTIONS_CREATE_FOR_SYNC,
        { productId: id, options: missingOptions },
        { isWrite: true, requestId: requestId ? `${requestId}:options-create` : undefined },
      );
      if (createdOptions.productOptionsCreate.userErrors.length > 0) {
        throw mapUserErrorsToGatewayError(createdOptions.productOptionsCreate.userErrors);
      }
    }
    const toVariantInput = (variant: Record<string, unknown>, variantId?: string): Record<string, unknown> => {
      const value: Record<string, unknown> = {};
      if (variantId) value.id = variantId;
      if (variant.price !== undefined) value.price = variant.price;
      if (variant.compareAtPrice !== undefined) value.compareAtPrice = variant.compareAtPrice;
      if (variant.barcode !== undefined) value.barcode = variant.barcode;
      value.inventoryItem = {
        sku: typeof variant.sku === "string" ? variant.sku : undefined,
        tracked: variant.inventoryTracked === true,
      };
      value.inventoryPolicy = variant.inventoryTracked === true ? "DENY" : "CONTINUE";
      if (typeof variant.mediaUrl === "string" && variant.mediaUrl.trim()) value.mediaSrc = [variant.mediaUrl.trim()];
      if (Array.isArray(variant.optionValues)) value.optionValues = variant.optionValues;
      return value;
    };
    const managedExistingVariantIds = requestedVariantIdsToManage === undefined
      ? existingVariantIds
      : requestedVariantIdsToManage.filter((variantId) => existingVariantIds.includes(variantId));
    const updates = etsyVariantMatch?.updates ?? desiredVariants.slice(0, managedExistingVariantIds.length).map((variant, index) => ({ variant, id: managedExistingVariantIds[index] }));
    const creates = etsyVariantMatch?.creates ?? desiredVariants.slice(managedExistingVariantIds.length);
    const deletes = etsyVariantMatch?.deletes ?? managedExistingVariantIds.slice(desiredVariants.length);
    const overlap = updates.length;
    const synchronized: ProductVariantSummary[] = [];
    if (overlap > 0) {
      interface VariantUpdateResponse {
        readonly productVariantsBulkUpdate: {
          readonly productVariants: readonly {
            readonly id: string;
            readonly title: string;
            readonly price: string;
            readonly compareAtPrice?: string | null;
            readonly barcode?: string | null;
            readonly inventoryItem?: { readonly sku?: string | null } | null;
          }[] | null;
          readonly userErrors: readonly MutationUserErrorItem[];
        };
      }
      const allVariantsToUpdate = updates.map(({variant, id: variantId}) => toVariantInput(variant, variantId));
      for (let i = 0; i < allVariantsToUpdate.length; i += 250) {
        const chunk = allVariantsToUpdate.slice(i, i + 250);
        const chunkReqId = requestId ? `${requestId}:variants-update:${Math.floor(i / 250)}` : undefined;
        const updated = await client.query<VariantUpdateResponse>(
          store,
          PRODUCT_VARIANTS_BULK_UPDATE_FOR_SYNC,
          {
            productId: id,
            variants: chunk,
          },
          { isWrite: true, requestId: chunkReqId },
        );
        if (updated.productVariantsBulkUpdate.userErrors.length > 0) {
          throw mapUserErrorsToGatewayError(updated.productVariantsBulkUpdate.userErrors);
        }
        for (const variant of updated.productVariantsBulkUpdate.productVariants ?? []) {
          synchronized.push({
            id: variant.id,
            productId: id,
            title: variant.title,
            price: variant.price,
            compareAtPrice: variant.compareAtPrice ?? undefined,
            barcode: variant.barcode ?? undefined,
            sku: variant.inventoryItem?.sku ?? undefined,
          });
        }
      }
    }
    if (creates.length > 0) {
      interface VariantCreateResponse {
        readonly productVariantsBulkCreate: {
          readonly productVariants: readonly {
            readonly id: string;
            readonly title: string;
            readonly price: string;
            readonly compareAtPrice?: string | null;
            readonly barcode?: string | null;
            readonly inventoryItem?: { readonly sku?: string | null } | null;
          }[] | null;
          readonly userErrors: readonly MutationUserErrorItem[];
        };
      }
      const allVariantsToCreate = creates.map((variant) => toVariantInput(variant));
      for (let i = 0; i < allVariantsToCreate.length; i += 250) {
        const chunk = allVariantsToCreate.slice(i, i + 250);
        const chunkReqId = requestId ? `${requestId}:variants-create:${Math.floor(i / 250)}` : undefined;
        const created = await client.query<VariantCreateResponse>(
          store,
          PRODUCT_VARIANTS_BULK_CREATE_MUTATION,
          {
            productId: id,
            variants: chunk,
          },
          { isWrite: true, requestId: chunkReqId },
        );
        if (created.productVariantsBulkCreate.userErrors.length > 0) {
          throw mapUserErrorsToGatewayError(created.productVariantsBulkCreate.userErrors);
        }
        for (const variant of created.productVariantsBulkCreate.productVariants ?? []) {
          synchronized.push({
            id: variant.id,
            productId: id,
            title: variant.title,
            price: variant.price,
            compareAtPrice: variant.compareAtPrice ?? undefined,
            barcode: variant.barcode ?? undefined,
            sku: variant.inventoryItem?.sku ?? undefined,
          });
        }
      }
    }
    if (deletes.length > 0) {
      interface VariantDeleteResponse {
        readonly productVariantsBulkDelete: {
          readonly product?: { readonly id: string } | null;
          readonly userErrors: readonly MutationUserErrorItem[];
        };
      }
      const allVariantsIdsToDelete = deletes;
      for (let i = 0; i < allVariantsIdsToDelete.length; i += 250) {
        const chunk = allVariantsIdsToDelete.slice(i, i + 250);
        const chunkReqId = requestId ? `${requestId}:variants-delete:${Math.floor(i / 250)}` : undefined;
        const deleted = await client.query<VariantDeleteResponse>(
          store,
          PRODUCT_VARIANTS_BULK_DELETE_FOR_SYNC,
          { productId: id, variantsIds: chunk },
          { isWrite: true, requestId: chunkReqId },
        );
        if (deleted.productVariantsBulkDelete.userErrors.length > 0) {
          throw mapUserErrorsToGatewayError(deleted.productVariantsBulkDelete.userErrors);
        }
      }
    }
    synchronizedVariants = synchronized;
    } catch (error: unknown) {
      if (error instanceof GatewayError && error.code === "SHOPIFY_PARTIAL_WRITE") {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new GatewayError(
        `Product updated (${id}) but failed to synchronize variants: ${message}`,
        "SHOPIFY_PARTIAL_WRITE",
        409,
        undefined,
        error,
        error instanceof GatewayError ? error.fields : undefined,
        false,
        { updatedProductId: id, reconciliationRequired: true },
        true,
      );
    }
  }

  const mapped = mapProductNode(raw.productUpdate.product);
  let updatedImages = mapped.images ? [...mapped.images] : [];
  let updatedFeaturedImage = mapped.featuredImage;

  if (fileUpdateList.length > 0) {
    const altById = new Map<string, string | undefined>();
    for (const item of fileUpdateList) {
      altById.set(item.id, item.alt);
      const parts = item.id.split("/");
      const last = parts[parts.length - 1];
      if (last && last !== item.id) {
        altById.set(last, item.alt);
      }
    }

    const resolveAlt = (targetId?: string, fallback?: string): string | undefined => {
      if (!targetId) return fallback;
      if (altById.has(targetId)) return altById.get(targetId);
      const parts = targetId.split("/");
      const last = parts[parts.length - 1];
      if (last && altById.has(last)) return altById.get(last);
      return fallback;
    };

    if (updatedFeaturedImage) {
      updatedFeaturedImage = {
        ...updatedFeaturedImage,
        altText: resolveAlt(updatedFeaturedImage.id, updatedFeaturedImage.altText),
      };
    }

    updatedImages = updatedImages.map((img) => ({
      ...img,
      altText: resolveAlt(img.id, img.altText),
    }));
  }

  if (mediaList.length > 0 && updatedImages.length === 0) {
    updatedImages = mediaList.map((m) => ({
      url: m.originalSource,
      altText: m.alt,
    }));
  }

  return {
    product: {
      ...mapped,
      variants: synchronizedVariants ?? mapped.variants,
      featuredImage: updatedFeaturedImage,
      images: updatedImages.length > 0 || mapped.images ? updatedImages : undefined,
    },
  };
}

export interface ProductBulkUpdateItemResult {
  readonly id: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly errorCode?: GatewayErrorCode;
  readonly reconciliationRequired?: boolean;
}

export interface ProductsBulkUpdateResult {
  readonly successCount: number;
  readonly failedCount: number;
  readonly updatedProductIds: readonly string[];
  readonly count: number;
  readonly reconciliationRequired?: boolean;
  readonly items: readonly ProductBulkUpdateItemResult[];
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let currentIndex = 0;

  async function worker(): Promise<void> {
    while (currentIndex < items.length) {
      const idx = currentIndex++;
      results[idx] = await fn(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export async function executeProductsBulkUpdate(
  store: StoreConfig,
  client: ShopifyGraphqlClient,
  payload: unknown,
  mode: "preview" | "apply" = "apply",
  requestId?: string,
): Promise<ProductsBulkUpdateResult> {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const products = p.products;
  if (!Array.isArray(products)) {
    throw new GatewayError("Products array is required", "SHOPIFY_USER_ERROR", 400);
  }

  for (const item of products) {
    if (!item || typeof item !== "object") {
      throw new GatewayError("Each product item must be an object", "SHOPIFY_USER_ERROR", 400);
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) {
      throw new GatewayError("Each product item must have a valid id", "SHOPIFY_USER_ERROR", 400);
    }
    if (!item.product || typeof item.product !== "object") {
      throw new GatewayError(`Product payload missing for item ${id}`, "SHOPIFY_USER_ERROR", 400);
    }
  }

  if (mode === "preview") {
    const items = products.map((item) => ({ id: String(item.id), ok: true }));
    return {
      successCount: items.length,
      failedCount: 0,
      updatedProductIds: items.map((i) => i.id),
      count: items.length,
      items,
    };
  }

  const results = await runWithConcurrency(
    products,
    3,
    async (item, index): Promise<ProductBulkUpdateItemResult & { readonly updatedId?: string }> => {
      const childRequestId = requestId ? `${requestId}:item-${index}` : undefined;
      try {
        const result = await executeProductsUpdate(store, client, item, "apply", childRequestId);
        return {
          id: result.product.id,
          ok: true,
          updatedId: result.product.id,
        };
      } catch (err: unknown) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        const isGatewayErr = err instanceof GatewayError;
        const isUnknownWriteState = isGatewayErr && err.code === "SHOPIFY_UNKNOWN_WRITE_STATE";
        const isPartialWrite = isGatewayErr && (err.code === "SHOPIFY_PARTIAL_WRITE" || err.reconciliationRequired);
        const recRequired = isUnknownWriteState || isPartialWrite || (isGatewayErr && Boolean(err.details?.reconciliationRequired));
        const errorCode = isGatewayErr ? err.code : undefined;

        return {
          id: String(item.id),
          ok: false,
          error: errorMsg,
          errorCode,
          reconciliationRequired: recRequired ? true : undefined,
        };
      }
    },
  );

  const updatedProductIds: string[] = [];
  const items: ProductBulkUpdateItemResult[] = [];
  let successCount = 0;
  let failedCount = 0;

  for (const res of results) {
    items.push({
      id: res.id,
      ok: res.ok,
      error: res.error,
      errorCode: res.errorCode,
      reconciliationRequired: res.reconciliationRequired,
    });
    if (res.ok && res.updatedId) {
      updatedProductIds.push(res.updatedId);
      successCount += 1;
    } else {
      failedCount += 1;
    }
  }

  const hasReconciliationRequired = items.some((it) => it.reconciliationRequired === true);

  return {
    successCount,
    failedCount,
    updatedProductIds,
    count: updatedProductIds.length,
    reconciliationRequired: hasReconciliationRequired ? true : undefined,
    items,
  };
}

export async function executeProductsDelete(
  store: StoreConfig,
  client: ShopifyGraphqlClient,
  payload: unknown,
  mode: "preview" | "apply" = "apply",
  requestId?: string,
): Promise<{ deletedProductId: string }> {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const id = typeof p.id === "string" ? p.id.trim() : "";
  if (!id) {
    throw new GatewayError("Product id is required", "SHOPIFY_USER_ERROR", 400);
  }

  if (mode === "preview") {
    return { deletedProductId: id };
  }

  interface ProductDeleteResponse {
    readonly productDelete: {
      readonly deletedProductId: string | null;
      readonly userErrors: readonly MutationUserErrorItem[];
    };
  }

  const raw = await client.query<ProductDeleteResponse>(
    store,
    PRODUCT_DELETE_MUTATION,
    { input: { id } },
    { isWrite: true, requestId },
  );

  if (raw.productDelete.userErrors && raw.productDelete.userErrors.length > 0) {
    throw mapUserErrorsToGatewayError(raw.productDelete.userErrors);
  }

  return {
    deletedProductId: raw.productDelete.deletedProductId ?? id,
  };
}
