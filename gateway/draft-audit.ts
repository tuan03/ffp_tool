import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";

import { resolveStoreProfile } from "../src/modules/seo-content";
import { assignAmazonVariantSkus, assignEtsyVariantSkus, buildAeoMetafieldValues } from "../src/modules/shopify-sync";
import type { ShopifyVariantInput } from "../src/modules/shopify-sync";
import type { GatewayDispatcher } from "./dispatcher";
import { listSalesChannels, verifyDraftChannels } from "./operations/publications";
import type { SalesChannel } from "./operations/publications";
import type { ShopifyGraphqlClient } from "./shopify-graphql-client";
import type { StoreConfig } from "./types";
import {
  createDispatcherMediaPageSource,
  createShopifySeoSnapshotReader,
} from "./seo-versioning/shopify-snapshot-reader";

const productId = z.string().regex(/^gid:\/\/shopify\/Product\/\d+$/);
const channelList = z.array(z.object({ id: z.string().min(1), name: z.string(), shop: z.boolean() })).min(1);
const channelRequest = z.object({
  store: z.string(), id: productId, channelAction: z.enum(["check", "repair"]),
  hasCustomize: z.boolean(), channels: channelList, updatedAt: z.string().min(1),
}).strict();
const channelCache = new Map<string, { until: number; channels: SalesChannel[] }>();

async function approvedChannels(store: StoreConfig, client: ShopifyGraphqlClient, expected?: SalesChannel[]) {
  const cached = channelCache.get(store.storeId);
  const channels = expected && cached && cached.until > Date.now() ? cached.channels : await listSalesChannels(store, client);
  if (channels !== cached?.channels) channelCache.set(store.storeId, { until: Date.now() + 60000, channels });
  if (expected && JSON.stringify(channels) !== JSON.stringify(expected)) throw new Error("CHANNELS_CHANGED");
  return channels;
}
const cardsSchema = z.object({ store: z.string().min(1), ids: z.array(productId).min(1).max(100) }).strict();
const cardsResponse = z.object({
  nodes: z.array(
    z
      .object({
        id: productId,
        title: z.string(),
        status: z.string(),
        updatedAt: z.string(),
        featuredImage: z.object({ url: z.string() }).nullish(),
        customizer: z.object({ value: z.string().nullish() }).nullish(),
      })
      .nullable(),
  ),
});

export function hasProductCustomize(customize: string | null | undefined): boolean {
  const trimmed = (customize ?? "").trim();
  if (!trimmed) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed === null || parsed === false) return false;
    if (Array.isArray(parsed)) return parsed.length > 0;
    if (typeof parsed === "object") return Object.keys(parsed as Record<string, unknown>).length > 0;
    return Boolean(parsed);
  } catch {
    return true;
  }
}

const variantSetSchema = z
  .object({
    presetId: z.string().min(1).max(120),
    sourcePlatform: z.enum(["amazon", "etsy", "manual"]),
    sourceId: z.string().min(1).max(80),
    productOptions: z
      .array(
        z.object({
          name: z.string().min(1).max(255),
          values: z.array(z.string().min(1).max(255)).min(1).max(100),
        }),
      )
      .min(1)
      .max(3),
    variants: z
      .array(
        z.object({
          price: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
          optionValues: z
            .array(
              z.object({
                optionName: z.string().min(1).max(255),
                name: z.string().min(1).max(255),
              }),
            )
            .min(1)
            .max(3),
        }),
      )
      .min(1)
      .max(100),
  })
  .strict();

const requestSchema = z
  .object({
    store: z.string().min(1),
    id: productId,
    remove: z
      .object({ requestId: z.string().uuid(), updatedAt: z.string().min(1), hash: z.string().min(1) })
      .strict()
      .optional(),
    publish: z
      .object({ requestId: z.string().uuid(), updatedAt: z.string().min(1), hash: z.string().min(1),
        channels: channelList.optional(), hasCustomize: z.boolean().optional() })
      .strict()
      .optional(),
    write: z
      .object({
        requestId: z.string().uuid(),
        updatedAt: z.string().min(1),
        hash: z.string().min(1),
        changes: z.record(z.string(), z.string().max(100000)).default({}),
        variantSet: variantSetSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const PRODUCT_SET_VARIANTS_MUTATION = `
  mutation DraftAuditSetVariants($identifier: ProductSetIdentifiers!, $input: ProductSetInput!) {
    productSet(synchronous: true, identifier: $identifier, input: $input) {
      product {
        id
        updatedAt
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

export function buildDraftVariantSetInput(variantSet: z.infer<typeof variantSetSchema>): {
  readonly productOptions: readonly { readonly name: string; readonly values: readonly { readonly name: string }[] }[];
  readonly variants: readonly {
    readonly optionValues: readonly { readonly optionName: string; readonly name: string }[];
    readonly price: string;
    readonly inventoryPolicy: "CONTINUE";
    readonly inventoryItem: { readonly sku: string; readonly tracked: false; readonly requiresShipping: true };
  }[];
} {
  const baseVariants: ShopifyVariantInput[] = variantSet.variants.map((variant) => ({
    price: variant.price,
    inventoryTracked: false,
    optionValues: variant.optionValues.map((option) => ({
      optionName: option.optionName,
      name: option.name,
    })),
  }));
  const cleanSourceId = variantSet.sourceId.trim();
  const assigned = variantSet.sourcePlatform === "manual"
    ? baseVariants.map((variant, index) => ({ ...variant, sku: `FFP-${cleanSourceId.toUpperCase()}-V${index + 1}` }))
    : variantSet.sourcePlatform === "etsy" && /^\d{6,20}$/.test(cleanSourceId)
      ? assignEtsyVariantSkus(baseVariants.map((variant) => ({ listingId: cleanSourceId, variant })))
      : assignAmazonVariantSkus(
          baseVariants.map((variant) => ({
            asin: cleanSourceId.toUpperCase().replace(/[^A-Z0-9]/g, "") || "PRESET",
            variant,
          })),
        );
  return {
    productOptions: variantSet.productOptions.map((option) => ({
      name: option.name,
      values: option.values.map((name) => ({ name })),
    })),
    variants: assigned.map((variant) => ({
      optionValues: (variant.optionValues ?? []).map((option) => ({
        optionName: option.optionName,
        name: option.name,
      })),
      price: String(variant.price),
      inventoryPolicy: "CONTINUE" as const,
      inventoryItem: {
        sku: variant.sku ?? "",
        tracked: false as const,
        requiresShipping: true as const,
      },
    })),
  };
}

type Metafields = Record<string, string | null>;

// Invert only the markup emitted by buildAeoSuiteHtml. Older products may have separate keys.
export function readDraftAeo(meta: Metafields): string {
  const html = meta.aeo_suite_html ?? "";
  const decode = (text: string): string =>
    text
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replaceAll("&quot;", '"')
      .replaceAll("&#039;", "'")
      .replaceAll("&amp;", "&");
  const quickSummary = meta.aeo_quick_summary ?? decode(html.match(/<p>([^<]*)<\/p>/i)?.[1] ?? "");
  const entries = [...html.matchAll(/<dt>([^<]*)<\/dt>\s*<dd>([^<]*)<\/dd>/gi)];
  const faq: unknown = meta.aeo_faq
    ? JSON.parse(meta.aeo_faq)
    : entries.map(([, question, answer]) => ({ question: decode(question), answer: decode(answer) }));
  return JSON.stringify({ quickSummary, faq, jsonLd: meta.aeo_json_ld ?? "" });
}

export function buildDraftPatch(
  changes: Record<string, string>,
  fields: Record<string, string>,
  meta: Metafields = {},
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const seo: Record<string, string> = {};
  const images: { id: string; altText: string }[] = [];
  for (const [key, value] of Object.entries(changes)) {
    if (!value.trim() || value.includes("\0")) throw new Error("INVALID_VALUE");
    if (key === "title" || key === "descriptionHtml") {
      if (
        key === "descriptionHtml" &&
        /[<>]/.test(value.replace(/<\/?(?:p|ul|li|ol|br|strong|b|em|i|h[2-6]|div|section)\s*\/?>/gi, ""))
      ) {
        throw new Error("UNSAFE_DESCRIPTION");
      }
      if (key === "title" && value.length > 255) throw new Error("INVALID_TITLE");
      patch[key] = value;
    } else if (key === "seoTitle" || key === "seoDescription") {
      seo[key === "seoTitle" ? "title" : "description"] = value;
    } else if (key.startsWith("alt:gid://shopify/MediaImage/") && Object.hasOwn(fields, key)) {
      images.push({ id: key.slice(4), altText: value });
    } else if (key === "aeo") {
      const aeo = z
        .object({
          quickSummary: z.string(),
          faq: z.array(z.object({ question: z.string(), answer: z.string() })),
          jsonLd: z.string(),
        })
        .strict()
        .parse(JSON.parse(value));
      if (/<\/script/i.test(aeo.jsonLd)) throw new Error("INVALID_AEO");
      patch.metafields = [
        ...(meta.aeo_quick_summary == null
          ? []
          : [
              {
                namespace: "custom",
                key: "aeo_quick_summary",
                type: "multi_line_text_field",
                value: aeo.quickSummary,
              },
            ]),
        ...(meta.aeo_faq == null
          ? []
          : [{ namespace: "custom", key: "aeo_faq", type: "json", value: JSON.stringify(aeo.faq) }]),
        ...buildAeoMetafieldValues(aeo),
      ];
    } else throw new Error("PROTECTED_FIELD");
  }
  if (images.length) patch.images = images;
  if (Object.keys(seo).length) patch.seo = seo;
  if (!Object.keys(patch).length) throw new Error("EMPTY_PATCH");
  return patch;
}

export async function handleDraftAudit(
  req: IncomingMessage,
  res: ServerResponse,
  dispatcher: GatewayDispatcher,
  client: ShopifyGraphqlClient,
  lookup: (id: string) => StoreConfig | undefined,
): Promise<void> {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  let error = "INVALID_AUDIT_REQUEST";
  try {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 500000) throw new Error();
    }
    const raw: unknown = JSON.parse(body);
    const plan = z.object({ store: z.string(), salesPlan: z.literal(true) }).strict().safeParse(raw);
    if (plan.success) {
      const store = lookup(plan.data.store);
      if (!store) throw new Error();
      error = "SHOPIFY_READ_FAILED";
      res.end(JSON.stringify({ channels: await approvedChannels(store, client) }));
      return;
    }
    const channelOp = channelRequest.safeParse(raw);
    if (channelOp.success) {
      const op = channelOp.data;
      const store = lookup(op.store);
      if (!store) throw new Error();
      error = "CHANNELS_CHANGED";
      const channels = await approvedChannels(store, client, op.channels);
      error = "SHOPIFY_READ_FAILED";
      const current = await client.query<{product: {status:string; updatedAt:string; customizer?: {value:string}|null}|null}>(
        store, 'query DraftRepair($id:ID!){product(id:$id){status updatedAt customizer:metafield(namespace:"custom",key:"amazon_customizer"){value}}}', {id:op.id});
      const product = current.product;
      if (product?.status !== "ACTIVE") {
        res.end(JSON.stringify({status: product?.status ?? "DELETED", updatedAt: product?.updatedAt}));
        return;
      }
      const repair = op.channelAction === "repair";
      error = "DRAFT_CHANGED";
      if (hasProductCustomize(product.customizer?.value) !== op.hasCustomize ||
        (repair && op.updatedAt !== product.updatedAt)) throw new Error();
      error = "PUBLISH_UNCERTAIN";
      res.end(JSON.stringify(await verifyDraftChannels(store,client,op.id,channels,op.hasCustomize,repair,op.updatedAt)));
      return;
    }
    const cards = cardsSchema.safeParse(raw);
    if (cards.success) {
      const store = lookup(cards.data.store);
      if (!store) throw new Error();
      error = "SHOPIFY_READ_FAILED";
      const { nodes } = cardsResponse.parse(
        await client.query<unknown>(
          store,
          'query DraftCards($ids:[ID!]!){nodes(ids:$ids){... on Product{id title status updatedAt featuredImage{url} customizer:metafield(namespace:"custom",key:"amazon_customizer"){value}}}}',
          { ids: cards.data.ids },
        ),
      );
      if (nodes.length !== cards.data.ids.length) throw new Error();
      const products = nodes.map((node, index) => {
        const id = cards.data.ids[index];
        if (!node) return { id, status: "DELETED" };
        if (node.id !== id) throw new Error();
        return {
          id,
          title: node.title,
          status: node.status,
          updatedAt: node.updatedAt,
          image: node.featuredImage?.url,
          hasCustomize: hasProductCustomize(node.customizer?.value),
        };
      });
      res.end(JSON.stringify({ products }));
      return;
    }
    const { store: storeId, id, write, remove, publish } = requestSchema.parse(raw);
    if ([write, remove, publish].filter(Boolean).length > 1) throw new Error();
    const store = lookup(storeId);
    if (!store) throw new Error();
    error = "SHOPIFY_READ_FAILED";
    const response = await dispatcher.dispatch({
      storeId,
      operation: "products.get",
      payload: { id, includeAllVariants: true },
    });
    if (!response.success) throw new Error();
    const { product } = z
      .object({
        product: z
          .object({
            updatedAt: z.string(),
            status: z.string(),
            variants: z.array(z.unknown()).optional(),
            images: z.array(z.object({ id: z.string() })).optional(),
            collections: z.array(z.unknown()).optional(),
            category: z.unknown().optional(),
            seoVersion: z.number().optional(),
          })
          .nullable(),
      })
      .parse(response.data);
    if (product?.status !== "DRAFT") {
      res.end(JSON.stringify({ status: product?.status ?? "DELETED" }));
      return;
    }
    const reader = createShopifySeoSnapshotReader(dispatcher, createDispatcherMediaPageSource(dispatcher));
    const snapshot = await reader.readSnapshot({
      storeId,
      shopifyProductGid: id,
      capturedAtUtc: new Date().toISOString(),
      source: "EXTERNAL_OBSERVATION",
    });
    if (snapshot.shopifyStatus !== "DRAFT" || snapshot.shopifyUpdatedAt !== product.updatedAt) throw new Error();
    if (remove) {
      error = "DRAFT_CHANGED";
      if (
        remove.hash !== snapshot.contentHash ||
        remove.updatedAt !== product.updatedAt ||
        snapshot.shopifyProductGid !== id
      )
        throw new Error();
      error = "DELETE_UNCERTAIN";
      const result = await dispatcher.dispatch({
        storeId,
        operation: "products.delete",
        mode: "apply",
        requestId: remove.requestId,
        payload: { id },
      });
      if (!result.success || !z.object({ deletedProductId: z.literal(id) }).safeParse(result.data).success)
        throw new Error();
      res.end(JSON.stringify({ deleted: true }));
      return;
    }
    if (publish) {
      error = "DRAFT_CHANGED";
      if (
        publish.hash !== snapshot.contentHash ||
        publish.updatedAt !== product.updatedAt ||
        snapshot.shopifyProductGid !== id
      )
        throw new Error();
      error = "SHOPIFY_READ_FAILED";
      const customMeta = await dispatcher.dispatch({
        storeId,
        operation: "metafields.get",
        payload: { ownerId: id, namespace: "custom", key: "amazon_customizer" },
      });
      if (!customMeta.success) throw new Error();
      const customizeVal = z.object({ value: z.string().nullable() }).parse(customMeta.data).value;
      const hasCustomize = hasProductCustomize(customizeVal);
      error = "DRAFT_CHANGED";
      if (publish.hasCustomize !== undefined && hasCustomize !== publish.hasCustomize) throw new Error();
      error = "CHANNELS_CHANGED";
      const targets = await approvedChannels(store, client, publish.channels);
      if (!targets.some(channel => !hasCustomize || !channel.shop)) throw new Error();
      error = "PUBLISH_UNCERTAIN";
      const activateResult = await dispatcher.dispatch({
        storeId,
        operation: "products.update",
        mode: "apply",
        requestId: publish.requestId,
        payload: { id, expectedUpdatedAt: publish.updatedAt, product: { status: "ACTIVE" } },
      });
      if (!activateResult.success) throw new Error();
      res.end(JSON.stringify(await verifyDraftChannels(store, client, id, targets, hasCustomize, true)));
      return;
    }
    const meta = Object.fromEntries(snapshot.aeoMetafields.map((field) => [field.key, field.value]));
    const fields: Record<string, string> = {
      title: snapshot.title,
      descriptionHtml: snapshot.descriptionHtml ?? "",
      seoTitle: snapshot.seoTitle ?? "",
      seoDescription: snapshot.seoDescription ?? "",
      aeo: readDraftAeo(meta),
      ...Object.fromEntries(snapshot.images.map((image) => ["alt:" + image.mediaGid, image.alt ?? ""])),
    };
    if (write) {
      error = "DRAFT_CHANGED";
      if (write.hash !== snapshot.contentHash || write.updatedAt !== product.updatedAt) throw new Error();
      if (product.seoVersion !== undefined) {
        error = "VERSIONED_PRODUCT_REQUIRES_REVIEW";
        throw new Error();
      }
      const hasChanges = Object.keys(write.changes).length > 0;
      const hasVariantSet = Boolean(write.variantSet);
      error = "INVALID_DRAFT_PATCH";
      if (!hasChanges && !hasVariantSet) throw new Error();
      const patch = hasChanges ? buildDraftPatch(write.changes, fields, meta) : null;
      const variantInput = write.variantSet ? buildDraftVariantSetInput(write.variantSet) : null;
      error = "WRITE_UNCERTAIN";
      if (patch) {
        const result = await dispatcher.dispatch({
          storeId,
          operation: "products.update",
          mode: "apply",
          requestId: write.requestId,
          payload: { id, expectedUpdatedAt: write.updatedAt, product: patch },
        });
        if (!result.success) throw new Error();
      }
      if (variantInput) {
        const variantResult = await client.query<{
          productSet: {
            product: { id: string; updatedAt: string } | null;
            userErrors: readonly { field?: readonly string[] | null; message: string; code?: string | null }[];
          };
        }>(
          store,
          PRODUCT_SET_VARIANTS_MUTATION,
          { identifier: { id }, input: variantInput },
          { isWrite: true, requestId: `${write.requestId}:variant-set` },
        );
        if (!variantResult.productSet?.product || (variantResult.productSet.userErrors?.length ?? 0) > 0) {
          throw new Error();
        }
      }
      res.end(JSON.stringify({ written: true }));
      return;
    }
    const custom = await dispatcher.dispatch({
      storeId,
      operation: "metafields.get",
      payload: { ownerId: id, namespace: "custom", key: "amazon_customizer" },
    });
    if (!custom.success) throw new Error();
    const customize = z.object({ value: z.string().nullable() }).parse(custom.data).value;
    const channels = await client
      .query<{
        product: {
          resourcePublications: { nodes: { isPublished: boolean }[]; pageInfo: { hasNextPage: boolean } };
        };
      }>(
        store,
        "query DraftChannels($id:ID!){product(id:$id){resourcePublications(first:100){nodes{isPublished} pageInfo{hasNextPage}}}}",
        { id },
      )
      .then((r) =>
        r.product.resourcePublications.nodes.some((n) => n.isPublished)
          ? "published"
          : r.product.resourcePublications.pageInfo.hasNextPage
            ? "unknown"
            : "none",
      )
      .catch(() => "unknown");
    // The canonical hash sorts media IDs. Restore storefront order for the reviewer.
    const order = new Map(product.images?.map((image, index) => [image.id, index] as const));
    const gallery = [...snapshot.images].sort(
      (left, right) =>
        (order.get(left.mediaGid) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right.mediaGid) ?? Number.MAX_SAFE_INTEGER),
    );
    const profile = resolveStoreProfile({ profileId: store.seoProfileId, storeId, siteDomain: store.shopDomain });
    res.end(
      JSON.stringify({
        fields,
        channels,
        customize,
        profile,
        status: product.status,
        updatedAt: product.updatedAt,
        hash: snapshot.contentHash,
        images: gallery,
        tags: snapshot.tags,
        type: snapshot.productType,
        handle: snapshot.handle,
        category: product.category,
        collections: product.collections,
        variants: product.variants,
        versioned: product.seoVersion !== undefined,
      }),
    );
  } catch {
    res.statusCode = 409;
    res.end(JSON.stringify({ error: { code: error } }));
  }
}
