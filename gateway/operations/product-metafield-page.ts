import { GatewayError } from "../errors";
import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type { StoreConfig } from "../types";

const PRODUCT_METAFIELD_PAGE_QUERY = `query ProductMetafieldPage($first: Int!, $after: String, $namespace: String!, $key: String!) {
  products(first: $first, after: $after, sortKey: ID) {
    nodes { id title status metafield(namespace: $namespace, key: $key) { value } }
    pageInfo { hasNextPage endCursor }
  }
}`;

const COLLECTION_PRODUCT_METAFIELD_PAGE_QUERY = `query CollectionProductMetafieldPage($collectionId: ID!, $first: Int!, $after: String, $namespace: String!, $key: String!) {
  collection(id: $collectionId) {
    products(first: $first, after: $after, sortKey: ID) {
      nodes { id title status metafield(namespace: $namespace, key: $key) { value } }
      pageInfo { hasNextPage endCursor }
    }
  }
}`;

interface ProductMetafieldPage {
  readonly shopDomain: string;
  readonly namespace: string;
  readonly key: string;
  readonly products: readonly { readonly id: string; readonly title: string; readonly status: string; readonly value: string | null }[];
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidResponse(): never {
  throw new GatewayError("Shopify returned an incomplete product metafield page.", "SHOPIFY_NETWORK_ERROR",
    502, undefined, undefined, undefined, false, { reason: "INVALID_METAFIELD_PAGE" });
}

export async function executeProductMetafieldPage(
  store: StoreConfig,
  client: Pick<ShopifyGraphqlClient, "query">,
  payload: unknown,
): Promise<ProductMetafieldPage> {
  const input = isRecord(payload) ? payload : {};
  const namespace = input.namespace;
  const key = input.key;
  const first = input.first ?? 200;
  const after = input.after ?? null;
  const collectionId = input.collectionId ?? null;
  if (typeof namespace !== "string" || !/^[a-zA-Z0-9_-]{3,255}$/.test(namespace) ||
    typeof key !== "string" || !/^[a-zA-Z0-9_-]{3,64}$/.test(key) ||
    typeof first !== "number" || !Number.isInteger(first) || first < 1 || first > 250 ||
    (after !== null && (typeof after !== "string" || after.trim() === "" || after.length > 4096)) ||
    (collectionId !== null && (typeof collectionId !== "string" || !/^gid:\/\/shopify\/Collection\/\d+$/.test(collectionId)))) {
    throw new GatewayError("A valid metafield namespace, key, page size and cursor are required.", "SHOPIFY_INVALID_INPUT", 400);
  }

  // No search index or status filter: callers compare actual values, including draft/archived products.
  let productConnection: unknown;
  if (collectionId !== null) {
    const response = await client.query<unknown>(store, COLLECTION_PRODUCT_METAFIELD_PAGE_QUERY, {
      collectionId, namespace, key, first, after,
    });
    if (!isRecord(response)) invalidResponse();
    if (response.collection === null) {
      throw new GatewayError("Shopify collection was not found.", "SHOPIFY_NOT_FOUND", 404);
    }
    if (!isRecord(response.collection)) invalidResponse();
    productConnection = response.collection.products;
  } else {
    const response = await client.query<unknown>(store, PRODUCT_METAFIELD_PAGE_QUERY, { namespace, key, first, after });
    if (!isRecord(response)) invalidResponse();
    productConnection = response.products;
  }
  if (!isRecord(productConnection) || !Array.isArray(productConnection.nodes) || !isRecord(productConnection.pageInfo)) invalidResponse();
  const pageInfo = productConnection.pageInfo;
  if (typeof pageInfo.hasNextPage !== "boolean" || (pageInfo.endCursor !== null && typeof pageInfo.endCursor !== "string") ||
    (pageInfo.hasNextPage && (!pageInfo.endCursor || pageInfo.endCursor === after || productConnection.nodes.length === 0))) invalidResponse();
  const products = productConnection.nodes.map((product: unknown) => {
    if (!isRecord(product) || typeof product.id !== "string" || !/^gid:\/\/shopify\/Product\/\d+$/.test(product.id) ||
      typeof product.title !== "string" || typeof product.status !== "string" || !["ACTIVE", "DRAFT", "ARCHIVED", "UNLISTED"].includes(product.status) ||
      (product.metafield !== null && (!isRecord(product.metafield) || typeof product.metafield.value !== "string"))) invalidResponse();
    return { id: product.id, title: product.title, status: product.status, value: product.metafield === null ? null : String(product.metafield.value) };
  });
  return { shopDomain: store.shopDomain, namespace, key, products, pageInfo: { hasNextPage: pageInfo.hasNextPage, endCursor: pageInfo.endCursor } };
}
