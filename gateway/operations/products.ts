import { GatewayError } from "../errors";
import { readAllProductVariants } from "./product-variant-pages";
import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type {
  ProductImageSummary,
  ProductListResult,
  ProductSummary,
  ProductVariantSummary,
  StoreConfig,
} from "../types";

const PRODUCTS_LIST_QUERY = `
  query ProductsList($first: Int, $after: String, $query: String) {
    products(first: $first, after: $after, query: $query) {
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
      edges {
        cursor
        node {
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
          collections(first: 10) {
            nodes {
              id
              title
              handle
            }
          }
          featuredImage {
            id
            url
            altText
            width
            height
          }
          media(first: 10) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              alt
              mediaContentType
              ... on MediaImage {
                id
                image {
                  url
                  altText
                  width
                  height
                }
              }
            }
          }
          seo {
            title
            description
          }
          metafield(namespace: "custom", key: "amazon_customizer") {
            id
            value
          }
          seoVersionMetafield: metafield(namespace: "custom", key: "seo_version") {
            value
            type
          }
          createdAt
          updatedAt
        }
      }
    }
  }
`;

const PRODUCTS_GET_QUERY = `
  query ProductsGet($id: ID!) {
    product(id: $id) {
      id
      title
      handle
      description
      descriptionHtml
      status
      vendor
      productType
      category { id name fullName }
      tags
      onlineStoreUrl
      collections(first: 50) {
        nodes {
          id
          title
          handle
        }
      }
      featuredImage {
        id
        url
        altText
        width
        height
      }
      media(first: 50) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          id
          alt
          mediaContentType
          ... on MediaImage {
            id
            image {
              url
              altText
              width
              height
            }
          }
        }
      }
      seo {
        title
        description
      }
      metafield(namespace: "custom", key: "amazon_customizer") {
        id
        value
      }
      seoVersionMetafield: metafield(namespace: "custom", key: "seo_version") {
        value
        type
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
            compareAtPrice
            sku
            barcode
            inventoryQuantity
          }
        }
      }
    }
  }
`;

export interface RawVariantNode {
  readonly id: string;
  readonly title: string;
  readonly price: string;
  readonly compareAtPrice?: string | null;
  readonly sku?: string | null;
  readonly barcode?: string | null;
  readonly inventoryQuantity?: number | null;
}

export interface RawImageNode {
  readonly id?: string | null;
  readonly url?: string | null;
  readonly altText?: string | null;
  readonly width?: number | null;
  readonly height?: number | null;
}

export interface RawMediaNode {
  readonly id: string;
  readonly alt?: string | null;
  readonly mediaContentType?: string | null;
  readonly image?: {
    readonly id?: string | null;
    readonly url?: string | null;
    readonly altText?: string | null;
    readonly width?: number | null;
    readonly height?: number | null;
  } | null;
}

export interface RawProductNode {
  readonly category?: { readonly id: string; readonly name: string; readonly fullName: string } | null;
  readonly id: string;
  readonly title: string;
  readonly handle: string;
  readonly description?: string | null;
  readonly descriptionHtml?: string | null;
  readonly status: "ACTIVE" | "ARCHIVED" | "DRAFT";
  readonly vendor?: string | null;
  readonly productType?: string | null;
  readonly tags?: readonly string[] | null;
  readonly onlineStoreUrl?: string | null;
  readonly collections?: {
    readonly nodes?: readonly {
      readonly id: string;
      readonly title: string;
      readonly handle?: string | null;
    }[] | null;
  } | null;
  readonly featuredImage?: RawImageNode | null;
  readonly media?: {
    readonly pageInfo?: { readonly hasNextPage?: boolean | null; readonly endCursor?: string | null } | null;
    readonly nodes?: readonly (RawMediaNode | null)[] | null;
  } | null;
  readonly images?: {
    readonly pageInfo?: { readonly hasNextPage?: boolean | null } | null;
    readonly edges?: readonly { readonly node: RawImageNode }[];
  } | null;
  readonly seo?: { readonly title?: string | null; readonly description?: string | null } | null;
  readonly metafield?: { readonly id?: string | null; readonly value?: string | null } | null;
  readonly seoVersionMetafield?: {
    readonly value?: string | null;
    readonly type?: string | null;
  } | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly variants?: {
    readonly pageInfo?: { readonly hasNextPage?: boolean | null } | null;
    readonly edges?: readonly { readonly node: RawVariantNode }[];
  } | null;
}

function mapImageNode(node?: RawImageNode | null): ProductImageSummary | undefined {
  if (!node || typeof node.url !== "string" || node.url.trim() === "") {
    return undefined;
  }
  return {
    id: node.id ?? undefined,
    url: node.url.trim(),
    altText: node.altText ?? undefined,
    width: typeof node.width === "number" ? node.width : undefined,
    height: typeof node.height === "number" ? node.height : undefined,
  };
}

export function mapProductNode(node: RawProductNode): ProductSummary {
  const variants: ProductVariantSummary[] = (node.variants?.edges ?? []).map((vEdge) => ({
    id: vEdge.node.id,
    productId: node.id,
    title: vEdge.node.title,
    price: vEdge.node.price,
    compareAtPrice: vEdge.node.compareAtPrice ?? undefined,
    sku: vEdge.node.sku ?? undefined,
    barcode: vEdge.node.barcode ?? undefined,
    inventoryQuantity: vEdge.node.inventoryQuantity ?? undefined,
  }));

  const featuredImage = mapImageNode(node.featuredImage);

  let images: ProductImageSummary[] | undefined;
  let hasMoreImages: boolean | undefined;

  if (node.media) {
    hasMoreImages = node.media.pageInfo?.hasNextPage !== undefined
      ? Boolean(node.media.pageInfo.hasNextPage)
      : undefined;
    const mediaNodes = Array.isArray(node.media.nodes) ? node.media.nodes : [];
    images = mediaNodes
      .filter((m): m is RawMediaNode & { image: { url: string } } => {
        return (
          m !== null &&
          typeof m === "object" &&
          (m.mediaContentType === undefined || m.mediaContentType === null || m.mediaContentType === "IMAGE") &&
          typeof m.image?.url === "string" &&
          m.image.url.trim() !== ""
        );
      })
      .map((m) => ({
        id: m.id.startsWith("gid://shopify/MediaImage/") ? m.id : `gid://shopify/MediaImage/${m.id.replace(/^gid:\/\/shopify\/\w+\//, "")}`,
        url: m.image.url.trim(),
        altText: typeof m.alt === "string" ? m.alt : (m.image.altText ?? undefined),
        width: typeof m.image.width === "number" ? m.image.width : undefined,
        height: typeof m.image.height === "number" ? m.image.height : undefined,
      }));
  } else if (node.images?.edges) {
    hasMoreImages = node.images.pageInfo?.hasNextPage !== undefined
      ? Boolean(node.images.pageInfo.hasNextPage)
      : undefined;
    images = node.images.edges
      .map((edge) => mapImageNode(edge?.node))
      .filter((img): img is ProductImageSummary => img !== undefined);
  }

  if (featuredImage && images && images.length > 0) {
    const matchedMedia = images.find((img) => img.url === featuredImage.url);
    if (matchedMedia?.id) {
      (featuredImage as { id?: string }).id = matchedMedia.id;
    }
  }

  const hasMoreVariants = node.variants?.pageInfo?.hasNextPage !== undefined
    ? Boolean(node.variants.pageInfo.hasNextPage)
    : undefined;
  const rawSeoVersion = node.seoVersionMetafield?.value;
  const seoVersion =
    node.seoVersionMetafield?.type === "number_integer" &&
    typeof rawSeoVersion === "string" &&
    /^\d+$/.test(rawSeoVersion) &&
    Number.isSafeInteger(Number(rawSeoVersion))
      ? Number(rawSeoVersion)
      : undefined;

  return {
    id: node.id,
    title: node.title,
    handle: node.handle,
    description: node.description ?? undefined,
    descriptionHtml: node.descriptionHtml ?? undefined,
    status: node.status,
    vendor: node.vendor ?? undefined,
    productType: node.productType ?? undefined,
    category: node.category ?? undefined,
    tags: node.tags ?? [],
    collections: node.collections?.nodes
      ? node.collections.nodes
          .filter((c): c is { id: string; title: string; handle?: string | null } => Boolean(c && c.id && c.title))
          .map((c) => ({
            id: c.id,
            title: c.title,
            handle: c.handle ?? undefined,
          }))
      : undefined,
    onlineStoreUrl: node.onlineStoreUrl ?? undefined,
    featuredImage,
    images,
    variants,
    seo:
      node.seo && (node.seo.title != null || node.seo.description != null)
        ? {
            title: node.seo.title ?? undefined,
            description: node.seo.description ?? undefined,
          }
        : undefined,
    ...(hasMoreVariants !== undefined ? { hasMoreVariants } : {}),
    ...(hasMoreImages !== undefined ? { hasMoreImages } : {}),
    hasCustomizer: Boolean(node.metafield?.value && node.metafield.value.trim().length > 0),
    ...(seoVersion !== undefined ? { seoVersion } : {}),
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

export async function executeProductsList(
  store: StoreConfig,
  client: ShopifyGraphqlClient,
  payload: unknown,
): Promise<ProductListResult> {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  if (p.limit !== undefined && (typeof p.limit !== "number" || p.limit <= 0)) {
    throw new GatewayError("Limit must be greater than 0", "SHOPIFY_USER_ERROR", 400);
  }
  const first = typeof p.limit === "number" && p.limit > 0 ? Math.min(p.limit, 250) : 50;
  const after = typeof p.cursor === "string" && p.cursor.trim() !== "" ? p.cursor.trim() : undefined;

  let queryFilter = typeof p.query === "string" ? p.query.trim() : "";
  if (typeof p.status === "string" && p.status.trim() !== "") {
    const statusFilter = `status:${p.status.trim().toLowerCase()}`;
    queryFilter = queryFilter ? `${queryFilter} AND ${statusFilter}` : statusFilter;
  }

  interface ProductsListResponse {
    readonly products: {
      readonly pageInfo: {
        readonly hasNextPage: boolean;
        readonly hasPreviousPage: boolean;
        readonly startCursor?: string | null;
        readonly endCursor?: string | null;
      };
      readonly edges: readonly {
        readonly cursor: string;
        readonly node: RawProductNode;
      }[];
    };
  }

  const raw = await client.query<ProductsListResponse>(store, PRODUCTS_LIST_QUERY, {
    first,
    after,
    query: queryFilter || undefined,
  });

  return {
    products: raw.products.edges.map((e) => mapProductNode(e.node)),
    pageInfo: {
      hasNextPage: raw.products.pageInfo.hasNextPage,
      hasPreviousPage: raw.products.pageInfo.hasPreviousPage,
      startCursor: raw.products.pageInfo.startCursor ?? undefined,
      endCursor: raw.products.pageInfo.endCursor ?? undefined,
    },
  };
}

export async function executeProductsGet(
  store: StoreConfig,
  client: ShopifyGraphqlClient,
  payload: unknown,
): Promise<{ product: ProductSummary | null }> {
  const p = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const id = typeof p.id === "string" ? p.id.trim() : "";
  if (!id) {
    throw new GatewayError("Product id is required", "SHOPIFY_INVALID_INPUT", 400);
  }

  interface ProductsGetResponse {
    readonly product: RawProductNode | null;
  }

  const raw = await client.query<ProductsGetResponse>(store, PRODUCTS_GET_QUERY, { id });
  if (p.includeAllVariants === true && raw.product?.variants?.pageInfo?.hasNextPage) {
    const variants = await readAllProductVariants(store, client, id);
    return { product: mapProductNode({ ...raw.product, variants: {
      edges: variants.map(node => ({ node })), pageInfo: { hasNextPage: false },
    } }) };
  }
  return {
    product: raw.product ? mapProductNode(raw.product) : null,
  };
}
