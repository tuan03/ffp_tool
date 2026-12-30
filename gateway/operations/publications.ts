import { GatewayError } from "../errors";
import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type { StoreConfig } from "../types";

interface PublicationPage {
  readonly publications: {
    readonly nodes: readonly { readonly id: string; readonly name: string; readonly catalog?: { readonly __typename: string } | null }[];
    readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor?: string | null };
  };
}

export interface ProductPublicationResult {
  readonly status: "completed" | "partial" | "failed";
  readonly channels: readonly { readonly id: string; readonly name: string; readonly published: boolean; readonly error?: string }[];
  readonly excludedChannels?: readonly string[];
  readonly error?: string;
}

const LIST = `query SalesChannels($after: String) {
  publications(first: 100, after: $after) { nodes { id name catalog { __typename } } pageInfo { hasNextPage endCursor } }
}`;
const READ = `query ChannelStatus($id: ID!, $publicationId: ID!) {
  product(id: $id) { status publishedOnPublication(publicationId: $publicationId) }
}`;
const PUBLISH = `mutation PublishChannel($id: ID!, $publicationId: ID!) {
  publishablePublish(id: $id, input: [{publicationId: $publicationId}]) { userErrors { message } }
}`;
const UNPUBLISH = `mutation UnpublishChannel($id: ID!, $publicationId: ID!) {
  publishableUnpublish(id: $id, input: [{publicationId: $publicationId}]) { userErrors { message } }
}`;

export function isShopAppPublicationName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized === "shop" || normalized === "shop app";
}

function requireProductId(payload: unknown): string {
  const productId = typeof payload === "object" && payload !== null && "productId" in payload ? payload.productId : undefined;
  if (typeof productId !== "string" || !/^gid:\/\/shopify\/Product\/\d+$/.test(productId)) {
    throw new GatewayError("Valid product ID is required", "SHOPIFY_INVALID_INPUT", 400);
  }
  return productId;
}

export function previewProductPublishAll(payload: unknown): { readonly preview: true; readonly productId: string } {
  return { preview: true, productId: requireProductId(payload) };
}

/** Discover current app/sales-channel publications, not market/B2B catalogs. */
export interface SalesChannel {
  id: string;
  name: string;
  shop: boolean;
}

export async function listSalesChannels(store: StoreConfig, client: ShopifyGraphqlClient): Promise<SalesChannel[]> {
  const channels = new Map<string, PublicationPage["publications"]["nodes"][number]>();
  const cursors = new Set<string>();
  let after: string | undefined;
  do {
    const page = await client.query<PublicationPage>(store, LIST, { after });
    for (const channel of page.publications.nodes) {
      if (!channel.catalog || channel.catalog.__typename === "AppCatalog") channels.set(channel.id, channel);
    }
    if (!page.publications.pageInfo.hasNextPage) break;
    const cursor = page.publications.pageInfo.endCursor;
    if (!cursor || cursors.has(cursor)) throw new GatewayError("Publication pagination is incomplete", "SHOPIFY_USER_ERROR", 502);
    cursors.add(cursor);
    after = cursor;
  } while (true);
  return Array.from(channels.values(), ({ id, name }) => ({ id, name, shop: isShopAppPublicationName(name) }))
    .sort((left, right) => left.id.localeCompare(right.id));
}

/** A single read checks the whole approved channel set, including negative Shop requirements. */
export async function verifyDraftChannels(
  store: StoreConfig, client: ShopifyGraphqlClient, productId: string, channels: readonly SalesChannel[],
  hasCustomize: boolean, apply: boolean, expectedVersion?: string,
): Promise<{
  status: string; updatedAt: string; hasCustomize: boolean; published: boolean;
  publicationStatus: "completed" | "partial"; publishedChannels: string[]; excludedChannels: string[];
  failedChannels: { name: string; error: string }[];
}> {
  if (!channels.some(c => !hasCustomize || !c.shop)) throw new Error("NO_SALES_CHANNEL");
  const declarations = channels.map((_, i) => "$p" + i + ":ID!").join(",");
  const fields = channels.map((_, i) => "c" + i + ":publishedOnPublication(publicationId:$p" + i + ")").join(" ");
  const document = "query DraftChannelState($id:ID!," + declarations + "){product(id:$id){status updatedAt " + fields + "}}";
  const variables = { id: productId, ...Object.fromEntries(channels.map((c,i) => ["p" + i, c.id])) };
  async function read() {
    const { product } = await client.query<{product: Record<string,unknown> | null}>(store, document, variables);
    if (product?.status !== "ACTIVE" || typeof product.updatedAt !== "string" ||
      channels.some((_, i) => typeof product["c" + i] !== "boolean")) throw new Error("CHANNELS_UNVERIFIED");
    return { updatedAt: product.updatedAt, states: channels.map((channel,i) => ({
      ...channel, exclude: hasCustomize && channel.shop, live: product["c" + i] === true,
    })) };
  }
  let snapshot = await read();
  if (apply && expectedVersion && expectedVersion !== snapshot.updatedAt) throw new Error("DRAFT_CHANGED");
  const changes = snapshot.states.filter(c => c.live === c.exclude).sort((a,b) => Number(b.exclude)-Number(a.exclude));
  if (apply && changes.length) {
    for (const channel of changes) {
      await client.query(store, channel.exclude ? UNPUBLISH : PUBLISH, {
        id: productId, publicationId: channel.id,
      }, { isWrite: true });
    }
    snapshot = await read();
  }
  const failedChannels = snapshot.states.filter(c => c.live === c.exclude).map(c => ({
    name: c.name, error: c.exclude ? "STILL_PUBLISHED" : "NOT_PUBLISHED",
  }));
  return {
    hasCustomize, updatedAt: snapshot.updatedAt, status: "ACTIVE",
    published: !failedChannels.length, publicationStatus: failedChannels.length ? "partial" : "completed",
    publishedChannels: snapshot.states.filter(c => !c.exclude && c.live).map(c => c.name),
    excludedChannels: snapshot.states.filter(c => c.exclude && !c.live).map(c => c.name), failedChannels,
  };
}

export async function executeProductPublishAll(store: StoreConfig, client: ShopifyGraphqlClient, payload: unknown): Promise<ProductPublicationResult> {
  const productId = requireProductId(payload);
  const excludeShopApp = typeof payload === "object" && payload !== null && "excludeShopApp" in payload && Boolean(payload.excludeShopApp);
  const channels = await listSalesChannels(store, client);
  if (!channels.length) return { status: "failed", channels: [], error: "No accessible sales channels were found." };
  const outcomes: ProductPublicationResult["channels"][number][] = [];
  const excludedChannels: string[] = [];
  for (const channel of channels.values()) {
    const isExcluded = excludeShopApp && isShopAppPublicationName(channel.name);
    try {
      const variables = { id: productId, publicationId: channel.id };
      const read = () => client.query<{ product: { status: string; publishedOnPublication: boolean } | null }>(store, READ, variables);
      const before = await read();
      if (!before.product || before.product.status !== "ACTIVE") throw new Error("Product must exist and be ACTIVE before publishing.");
      if (isExcluded) {
        if (before.product.publishedOnPublication) {
          const response = await client.query<{ publishableUnpublish: { userErrors: readonly { message: string }[] } | null }>(store, UNPUBLISH, variables, { isWrite: true });
          if (!response.publishableUnpublish || response.publishableUnpublish.userErrors.length) {
            throw new Error(response.publishableUnpublish?.userErrors.map(error => error.message).join("; ") || "Unpublication was not confirmed.");
          }
          if ((await read()).product?.publishedOnPublication) throw new Error("Channel unpublication was not confirmed.");
        }
        excludedChannels.push(channel.name);
        continue;
      }
      if (!before.product.publishedOnPublication) {
        const response = await client.query<{ publishablePublish: { userErrors: readonly { message: string }[] } | null }>(store, PUBLISH, variables, { isWrite: true });
        if (!response.publishablePublish || response.publishablePublish.userErrors.length) {
          throw new Error(response.publishablePublish?.userErrors.map(error => error.message).join("; ") || "Publication was not confirmed.");
        }
        if (!(await read()).product?.publishedOnPublication) throw new Error("Channel publication was not confirmed.");
      }
      outcomes.push({ id: channel.id, name: channel.name, published: true });
    } catch (error: unknown) {
      outcomes.push({ id: channel.id, name: channel.name, published: false,
        error: error instanceof GatewayError ? error.code : error instanceof Error ? error.message : "Publication failed." });
    }
  }
  const hasTargets = outcomes.length > 0;
  return {
    status: hasTargets && outcomes.every(channel => channel.published) ? "completed" : hasTargets ? "partial" : "failed",
    channels: outcomes,
    ...(excludedChannels.length > 0 ? { excludedChannels } : {}),
  };
}
