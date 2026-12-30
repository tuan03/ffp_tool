import assert from "node:assert/strict";
import test from "node:test";

import { executeProductPublishAll, verifyDraftChannels } from "../operations/publications";
import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type { StoreConfig } from "../types";
import { GatewayDispatcher } from "../dispatcher";
import { InMemoryStoreRegistry } from "../store-registry";

const store = { storeId: "sample", shopDomain: "sample.myshopify.com", apiVersion: "2026-07" } as StoreConfig;

test("draft repair verifies the group, removes forbidden Shop and only adds missing channels", async () => {
  const channels = ["Online Store", "Shop", "POS"].map((name,i)=>({name,id:"gid://shopify/Publication/"+(i+1),shop:i===1}));
  const writes: string[] = [];
  const client = clientWithQuery(async (q, vars) => {
    if (q.includes("mutation")) {
      writes.push(String(vars?.publicationId));
      return {};
    }
    return { product: {status:"ACTIVE", updatedAt:"v1", c0:true, c1:!writes.length, c2:writes.length===2} };
  });
  const check = await verifyDraftChannels(store,client,"gid://shopify/Product/1",channels,true,false);
  assert.equal(check.publicationStatus,"partial");
  assert.equal(writes.length,0);
  const fixed = await verifyDraftChannels(store,client,"gid://shopify/Product/1",channels,true,true);
  assert.deepEqual(writes, channels.slice(1).map(c=>c.id));
  assert.equal(fixed.publicationStatus,"completed");
  assert.deepEqual(fixed.excludedChannels,["Shop"]);
});

function clientWithQuery(query: (document: string, variables?: Record<string, unknown>) => Promise<unknown>): ShopifyGraphqlClient {
  return { query: (_store: StoreConfig, document: string, variables?: Record<string, unknown>) => query(document, variables) } as ShopifyGraphqlClient;
}

test("publishes every accessible sales channel across pages and verifies publication", async () => {
  const writes: string[] = [];
  const client = clientWithQuery(async (document, variables) => {
    if (document.includes("query SalesChannels")) return {
      publications: { nodes: variables?.after ? [{ id: "gid://shopify/Publication/2", name: "POS", catalog: { __typename: "AppCatalog" } }]
        : [{ id: "gid://shopify/Publication/1", name: "Online Store", catalog: { __typename: "AppCatalog" } },
          { id: "gid://shopify/Publication/3", name: "Market", catalog: { __typename: "MarketCatalog" } }],
      pageInfo: { hasNextPage: !variables?.after, endCursor: variables?.after ? null : "next" } },
    };
    if (document.includes("mutation PublishChannel")) { writes.push(String(variables?.publicationId)); return { publishablePublish: { userErrors: [] } }; }
    return { product: { status: "ACTIVE", publishedOnPublication: writes.includes(String(variables?.publicationId)) } };
  });
  const result = await executeProductPublishAll(store, client, { productId: "gid://shopify/Product/1" });
  assert.equal(result.status, "completed");
  assert.deepEqual(writes, ["gid://shopify/Publication/1", "gid://shopify/Publication/2"]);
  assert.equal(result.channels.length, 2);
});

test("channel failure remains partial and retry skips channels already published", async () => {
  let writes = 0;
  const result = await executeProductPublishAll(store, clientWithQuery(async document => {
    if (document.includes("query SalesChannels")) return { publications: { nodes: [{ id: "gid://shopify/Publication/1", name: "Online Store", catalog: null }], pageInfo: { hasNextPage: false } } };
    if (document.includes("mutation")) { writes += 1; return { publishablePublish: { userErrors: [{ message: "Channel rejects product" }] } }; }
    return { product: { status: "ACTIVE", publishedOnPublication: false } };
  }), { productId: "gid://shopify/Product/1" });
  assert.equal(result.status, "partial");
  assert.equal(result.channels[0].published, false);
  assert.equal(writes, 1);
  await executeProductPublishAll(store, clientWithQuery(async document => {
    if (document.includes("query SalesChannels")) return { publications: { nodes: [{ id: "gid://shopify/Publication/1", name: "Online Store", catalog: null }], pageInfo: { hasNextPage: false } } };
    assert.ok(!document.includes("mutation"));
    return { product: { status: "ACTIVE", publishedOnPublication: true } };
  }), { productId: "gid://shopify/Product/1" });
});

test("missing scopes, empty channels, inactive product and broken pagination cannot report success", async () => {
  await assert.rejects(executeProductPublishAll(store, clientWithQuery(async () => { throw new Error("Access denied"); }), { productId: "gid://shopify/Product/1" }), /Access denied/);
  const empty = await executeProductPublishAll(store, clientWithQuery(async () => ({ publications: { nodes: [], pageInfo: { hasNextPage: false } } })), { productId: "gid://shopify/Product/1" });
  assert.equal(empty.status, "failed");
  await assert.rejects(executeProductPublishAll(store, clientWithQuery(async () => ({ publications: { nodes: [], pageInfo: { hasNextPage: true } } })), { productId: "gid://shopify/Product/1" }), /pagination/i);
  const inactive = await executeProductPublishAll(store, clientWithQuery(async document => document.includes("SalesChannels")
    ? { publications: { nodes: [{ id: "gid://shopify/Publication/1", name: "Online", catalog: null }], pageInfo: { hasNextPage: false } } }
    : { product: { status: "DRAFT", publishedOnPublication: false } }), { productId: "gid://shopify/Product/1" });
  assert.equal(inactive.status, "partial");
});

test("publication operation respects preview, request IDs and cached replay", async () => {
  const registry = new InMemoryStoreRegistry();
  registry.registerStore({ ...store, auth: { type: "static", staticToken: "test-only" } });
  let reads = 0;
  const dispatcher = new GatewayDispatcher({ storeRegistry: registry, graphqlClient: clientWithQuery(async () => {
    reads += 1;
    return { publications: { nodes: [], pageInfo: { hasNextPage: false } } };
  }) });
  const input = { storeId: "sample", operation: "products.publishAll", payload: { productId: "gid://shopify/Product/1" } };
  await dispatcher.dispatch({ ...input, mode: "preview" });
  assert.equal(reads, 0);
  await assert.rejects(dispatcher.dispatch({ ...input, mode: "preview", payload: { productId: "invalid" } }), /product ID/);
  await assert.rejects(dispatcher.dispatch({ ...input, mode: "apply" }), /requestId/);
  await dispatcher.dispatch({ ...input, mode: "apply", requestId: "publish-1" });
  await dispatcher.dispatch({ ...input, mode: "apply", requestId: "publish-1" });
  assert.equal(reads, 1);
  await dispatcher.dispatch({ ...input, mode: "apply", requestId: "publish-2" });
  assert.equal(reads, 2);
});

test("excludeShopApp skips and unpublishes Shop channel while publishing all other sales channels", async () => {
  const published = new Set<string>(["gid://shopify/Publication/shop"]);
  const publishCalls: string[] = [];
  const unpublishCalls: string[] = [];
  const client = clientWithQuery(async (document, variables) => {
    if (document.includes("query SalesChannels")) {
      return {
        publications: {
          nodes: [
            { id: "gid://shopify/Publication/1", name: "Online Store", catalog: { __typename: "AppCatalog" } },
            { id: "gid://shopify/Publication/shop", name: "Shop", catalog: { __typename: "AppCatalog" } },
            { id: "gid://shopify/Publication/3", name: "Point of Sale", catalog: { __typename: "AppCatalog" } },
            { id: "gid://shopify/Publication/4", name: "Google & YouTube", catalog: { __typename: "AppCatalog" } },
            { id: "gid://shopify/Publication/5", name: "Facebook & Instagram", catalog: { __typename: "AppCatalog" } },
            { id: "gid://shopify/Publication/6", name: "Inbox", catalog: { __typename: "AppCatalog" } },
          ],
          pageInfo: { hasNextPage: false },
        },
      };
    }
    const pubId = String(variables?.publicationId ?? "");
    if (document.includes("mutation PublishChannel")) {
      publishCalls.push(pubId);
      published.add(pubId);
      return { publishablePublish: { userErrors: [] } };
    }
    if (document.includes("mutation UnpublishChannel")) {
      unpublishCalls.push(pubId);
      published.delete(pubId);
      return { publishableUnpublish: { userErrors: [] } };
    }
    return { product: { status: "ACTIVE", publishedOnPublication: published.has(pubId) } };
  });

  const withCustomize = await executeProductPublishAll(store, client, {
    productId: "gid://shopify/Product/1",
    excludeShopApp: true,
  });
  assert.equal(withCustomize.status, "completed");
  assert.equal(withCustomize.channels.length, 5);
  assert.deepEqual(withCustomize.excludedChannels, ["Shop"]);
  assert.deepEqual(unpublishCalls, ["gid://shopify/Publication/shop"]);
  assert.ok(!publishCalls.includes("gid://shopify/Publication/shop"));

  const withoutCustomize = await executeProductPublishAll(store, client, {
    productId: "gid://shopify/Product/1",
    excludeShopApp: false,
  });
  assert.equal(withoutCustomize.status, "completed");
  assert.equal(withoutCustomize.channels.length, 6);
  assert.equal(withoutCustomize.excludedChannels, undefined);
  assert.ok(publishCalls.includes("gid://shopify/Publication/shop"));
});
