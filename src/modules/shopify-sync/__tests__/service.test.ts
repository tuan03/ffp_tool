import assert from "node:test/reporters";
import test from "node:test";
import assertStrict from "node:assert/strict";

import {
  buildProductDescriptionHtml,
  buildAeoMetafields,
  buildAeoSuiteHtml,
  compactCustomizerConfigForMetafield,
  createDryRunGateway,
  fromCustomizationNormalizerBatch,
  fromCustomizationNormalizerProduct,
  prepareShopifySyncProduct,
  getShopifySyncRunner,
  replaceUrlsInObject,
  rollbackProductSync,
  runMockShopifySync,
  runShopifySync,
  shopifySyncMockData,
  syncSingleProduct,
  type ShopifyGateway,
  type ShopifySyncProductInput,
} from "../index";
import type { CrawlProduct } from "../../customization-normalizer";

test("buildProductDescriptionHtml formats description, bullet points and specs table", () => {
  const sampleProduct: Partial<CrawlProduct> = {
    description: "Handcrafted leather handbag",
    bulletPoints: ["Durable leather", "Personalized tag"],
    productDetails: {
      Dimensions: "10x8x4 inches",
      Material: "PU Leather",
    },
  };

  const html = buildProductDescriptionHtml(sampleProduct);
  assertStrict.ok(html.includes("Handcrafted leather handbag"));
  assertStrict.ok(html.includes("<li>Durable leather</li>"));
  assertStrict.ok(html.includes("<h3>Specifications</h3>"));
  assertStrict.ok(html.includes("Dimensions"));
});

const SAMPLE_AEO_JSON_LD = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [
    { "@type": "Product", name: "Faith & Family Handbag" },
    { "@type": "FAQPage", mainEntity: [] },
  ],
});

test("buildAeoSuiteHtml creates escaped semantic HTML for summary and FAQ", () => {
  const html = buildAeoSuiteHtml({
    quickSummary: "A <strong>grounded</strong> summary & overview.",
    faq: [{ question: "Is it <safe>?", answer: "Yes & documented." }],
    jsonLd: SAMPLE_AEO_JSON_LD,
  });

  assertStrict.match(html, /<h2>AEO Suite \(AI Search &amp; Overview Optimization\)<\/h2>/);
  assertStrict.match(html, /A &lt;strong&gt;grounded&lt;\/strong&gt; summary &amp; overview\./);
  assertStrict.match(html, /<dt>Is it &lt;safe&gt;\?<\/dt>/);
  assertStrict.match(html, /<dd>Yes &amp; documented\.<\/dd>/);
});

test("buildAeoMetafields validates Product and FAQPage JSON-LD before Shopify writes", () => {
  const fields = buildAeoMetafields("gid://shopify/Product/1", {
    quickSummary: "Grounded product summary.",
    faq: [{ question: "What is included?", answer: "The pictured product." }],
    jsonLd: SAMPLE_AEO_JSON_LD,
  });

  assertStrict.deepEqual(fields.map(({ key, type }) => ({ key, type })), [
    { key: "aeo_suite_html", type: "multi_line_text_field" },
    { key: "aeo_json_ld", type: "json" },
  ]);
  assertStrict.equal(fields[1].value, SAMPLE_AEO_JSON_LD);
  assertStrict.throws(
    () => buildAeoMetafields("gid://shopify/Product/1", {
      quickSummary: "Grounded product summary.",
      faq: [{ question: "What is included?", answer: "The pictured product." }],
      jsonLd: JSON.stringify({ "@context": "https://schema.org", "@graph": [{ "@type": "Product" }] }),
    }),
    /Product and FAQPage/,
  );
});

test("fromCustomizationNormalizerProduct adapts normalized crawl product into ShopifySyncProductInput", () => {
  const crawlProduct: CrawlProduct = {
    id: "prod-100",
    parentAsin: "B0GQ33XWW7",
    canonicalUrl: "https://amazon.com/dp/B0GQ33XWW7",
    title: "Personalized Handbag - C01",
    description: "A great bag",
    descriptionHtml: "<p>SEO description without re-escaping</p>",
    categories: ["Fashion", "Handbags"],
    handle: "seo-handbag-c01",
    seo: {
      title: "SEO Handbag",
      description: "Personalized handbag SEO description",
      aeo_quick_summary: "A grounded handbag summary.",
      aeo_faq: [{ question: "What is shown?", answer: "A personalized handbag." }],
      aeo_json_ld: SAMPLE_AEO_JSON_LD,
    },
    bulletPoints: ["Feature 1"],
    media: [
      {
        url: "https://m.media-amazon.com/images/I/71xyz.jpg",
        alt: "Personalized Handbag - C01 - Image 1",
        friendlyFileName: "media-img-1.jpg",
      },
      {
        url: "https://m.media-amazon.com/images/I/video.mp4",
        kind: "VIDEO",
        alt: "Product video",
      },
    ],
    variants: [
      {
        id: "var-1",
        title: "Medium",
        price: 49.99,
        options: { Size: "Medium" },
      },
    ],
    customization: {
      hasCustomization: true,
      source: {
        asin: "b0child001",
      },
      assets: [
        {
          url: "https://m.media-amazon.com/images/I/61base.jpg",
          alt: "Personalized Handbag - C01 - Base Preview",
          friendlyFileName: "base-preview.jpg",
          roles: ["base"],
        },
      ],
    },
    customizerAuditStatus: "verified_custom",
  };

  const adapted = fromCustomizationNormalizerProduct(crawlProduct);

  assertStrict.equal(adapted.id, "prod-100");
  assertStrict.equal(adapted.amazonAsin, "B0CHILD001");
  assertStrict.equal(adapted.amazonParentAsin, "B0GQ33XWW7");
  assertStrict.equal(adapted.title, "Personalized Handbag - C01");
  assertStrict.equal(adapted.descriptionHtml, "<p>SEO description without re-escaping</p>");
  assertStrict.equal(adapted.handle, "seo-handbag-c01");
  assertStrict.deepEqual(adapted.seo, {
    title: "SEO Handbag",
    description: "Personalized handbag SEO description",
  });
  assertStrict.deepEqual(adapted.aeo, {
    quickSummary: "A grounded handbag summary.",
    faq: [{ question: "What is shown?", answer: "A personalized handbag." }],
    jsonLd: SAMPLE_AEO_JSON_LD,
  });
  assertStrict.equal(adapted.tags?.includes("has-customizer"), false);
  assertStrict.ok(!adapted.tags?.some(tag => /^(asin|ffp-source):/i.test(tag)));
  assertStrict.equal(adapted.tags?.includes("Handbags"), false);
  assertStrict.equal(adapted.media?.length, 1);
  assertStrict.equal(adapted.media?.[0].originalSource, "https://m.media-amazon.com/images/I/71xyz.jpg");
  assertStrict.equal(adapted.variants?.length, 1);
  assertStrict.equal(adapted.variants?.[0].price, "49.99");
  assertStrict.ok(adapted.customization?.hasCustomization);
  assertStrict.equal(adapted.customization?.assets?.length, 1);
  assertStrict.equal(adapted.customization?.assets?.[0].friendlyFileName, "base-preview.jpg");
  assertStrict.equal(adapted.customizerAuditStatus, "verified_custom");
  assertStrict.equal(adapted.vendor, "FFP Store");

  const adaptedChillgen = fromCustomizationNormalizerProduct(crawlProduct, { vendor: "CHILLGEN", productType: "Rug" });
  assertStrict.equal(adaptedChillgen.vendor, "CHILLGEN");
  assertStrict.equal(adaptedChillgen.productType, "Rug");

  const adaptedJeminise = fromCustomizationNormalizerProduct(crawlProduct, { vendor: "JEMINISE", productType: "Blanket" });
  assertStrict.equal(adaptedJeminise.vendor, "JEMINISE");
  assertStrict.equal(adaptedJeminise.productType, "Blanket");

  const adaptedFamily = fromCustomizationNormalizerProduct(
    { ...crawlProduct, asin: "B0CHILD001", parentAsin: " b0parent01 " },
    { amazonParentAsin: "B0INPUT001" },
  );
  assertStrict.equal(adaptedFamily.amazonAsin, "B0CHILD001");
  assertStrict.equal(adaptedFamily.amazonParentAsin, "B0PARENT01");

  // Test Money object support as produced by amazon-crawler
  const moneyProduct = {
    ...crawlProduct,
    categories: ["Home & Kitchen", "Bedding"],
    variants: [
      {
        id: "var-money",
        price: { raw: "$59.99", amount: 59.99, currency: "USD" },
        compareAtPrice: { raw: "$79.99", amount: 79.99, currency: "USD" },
        options: { Size: "Queen" },
      },
    ],
  };
  const adaptedMoney = fromCustomizationNormalizerProduct(moneyProduct);
  assertStrict.equal(adaptedMoney.productType, "Bedding");
  assertStrict.equal(adaptedMoney.variants?.[0].price, "59.99");
  assertStrict.equal(adaptedMoney.variants?.[0].compareAtPrice, "79.99");
});

test("sync writes custom.audit_status and removes a stale customizer for verified static products", async () => {
  const operations: string[] = [];
  const gateway: ShopifyGateway = {
    async createProduct() {
      return { productId: "gid://shopify/Product/static-1", productHandle: "static-product" };
    },
    async updateProduct() {
      return { productId: "gid://shopify/Product/static-1", productHandle: "static-product" };
    },
    async createVariants() {
      return { createdCount: 0 };
    },
    async uploadFile() {
      return { fileId: "unused", shopifyCdnUrl: "https://cdn.shopify.com/unused" };
    },
    async setProductMetafield(input) {
      operations.push(`set:${input.namespace}.${input.key}:${input.value}`);
      return { success: true };
    },
    async deleteProductMetafield(input) {
      operations.push(`delete:${input.namespace}.${input.key}`);
      return { success: true };
    },
  };
  const result = await syncSingleProduct({
    title: "Static Design",
    descriptionHtml: "<p>Static design</p>",
    amazonAsin: "B0STATIC01",
    amazonParentAsin: "B0STATIC01",
    customization: null,
    customizerAuditStatus: "verified_static",
  }, { gateway, existingProductId: "gid://shopify/Product/static-1" });

  assertStrict.equal(result.success, true);
  assertStrict.ok(operations.includes("delete:custom.amazon_customizer"));
  assertStrict.ok(operations.includes("set:custom.audit_status:verified_static"));
});

test("crawl sync rejects missing or invalid parent instead of substituting the child ASIN", () => {
  for (const parentAsin of [undefined, "", "invalid"]) {
    const adapted = fromCustomizationNormalizerProduct({ id: "unknown-parent", asin: "B0CHILD001", parentAsin,
      title: "Sample", variants: [], media: [] });
    assertStrict.equal(adapted.amazonParentAsin, undefined);
    assertStrict.throws(() => prepareShopifySyncProduct(adapted), /custom\.amazon_parent_asin/);
  }
  const standalone = fromCustomizationNormalizerProduct({ id: "standalone", asin: "B0CHILD001", parentAsin: "B0CHILD001",
    title: "Sample", variants: [], media: [] });
  assertStrict.equal(prepareShopifySyncProduct(standalone).amazonParentAsin, "B0CHILD001");
});

test("a mixed-family batch retains each product parent despite a legacy batch override", () => {
  const batch = fromCustomizationNormalizerBatch({ jobId: "mixed", status: "completed",
    products: [
      { id: "one", asin: "B0CHILD001", parentAsin: "B0PARENT01", title: "One" },
      { id: "two", asin: "B0CHILD002", parentAsin: "B0PARENT02", title: "Two" },
    ],
    normalizationSummary: { totalProducts: 2, customizedProducts: 0, untouchedProducts: 2, normalizedAssetsCount: 0 },
  }, { amazonParentAsin: "B0INPUT001" });
  assertStrict.deepEqual(batch.products.map(product => product.amazonParentAsin), ["B0PARENT01", "B0PARENT02"]);
});

test("missing parent fails before any Shopify gateway call even with a legacy override", async () => {
  const product = fromCustomizationNormalizerProduct({ id: "missing-parent", asin: "B0CHILD001", title: "Sample" },
    { amazonParentAsin: "B0INPUT001" });
  const calls: string[] = [];
  const gateway = new Proxy(createDryRunGateway(), {
    get(target, property, receiver) {
      calls.push(String(property));
      return Reflect.get(target, property, receiver);
    },
  });
  const result = await syncSingleProduct(product, { gateway });
  assertStrict.equal(result.success, false);
  assertStrict.match(result.error ?? "", /custom\.amazon_parent_asin/);
  assertStrict.deepEqual(calls, []);
});

test("fromCustomizationNormalizerProduct omits variants whose Amazon selling price is missing", () => {
  const crawlProduct = {
    id: "missing-price",
    parentAsin: "B0MISSING01",
    canonicalUrl: "https://amazon.com/dp/B0MISSING01",
    title: "Missing price",
    media: [],
    variants: [
      { id: "missing", price: null, options: { Size: "Twin" } },
      { id: "priced", price: { amount: 29.95, currency: "USD" }, options: { Size: "Queen" } },
    ],
  } as unknown as CrawlProduct;

  const adapted = fromCustomizationNormalizerProduct(crawlProduct);

  assertStrict.equal(adapted.variants?.length, 1);
  assertStrict.equal(adapted.variants?.[0].price, "29.95");
  assertStrict.notEqual(adapted.variants?.[0].price, "0.00");
});

test("fromCustomizationNormalizerProduct maps Amazon ASIN metadata without customization", () => {
  const crawlProduct = {
    id: "standard-product",
    asin: "b0std00002",
    parentAsin: "b0parent02",
    title: "Standard product",
    media: [],
    variants: [],
    customization: null,
  } as unknown as CrawlProduct;

  const adapted = fromCustomizationNormalizerProduct(crawlProduct);

  assertStrict.equal(adapted.amazonAsin, "B0STD00002");
  assertStrict.equal(adapted.amazonParentAsin, "B0PARENT02");
  assertStrict.equal(adapted.customization, null);
});

test("replaceUrlsInObject replaces all matched URLs recursively", () => {
  const replacements = new Map<string, string>([
    ["https://amazon.com/old-base.jpg", "https://cdn.shopify.com/s/files/new-base.jpg"],
    ["https://amazon.com/old-thumb.jpg", "https://cdn.shopify.com/s/files/new-thumb.jpg"],
  ]);

  const target = {
    preview: "https://amazon.com/old-base.jpg",
    nested: {
      images: [
        "https://amazon.com/old-thumb.jpg",
        "https://amazon.com/untouched.jpg",
      ],
    },
    count: 10,
  };

  const result = replaceUrlsInObject(target, replacements) as typeof target;

  assertStrict.equal(result.preview, "https://cdn.shopify.com/s/files/new-base.jpg");
  assertStrict.equal(result.nested.images[0], "https://cdn.shopify.com/s/files/new-thumb.jpg");
  assertStrict.equal(result.nested.images[1], "https://amazon.com/untouched.jpg");
  assertStrict.equal(result.count, 10);
});

test("syncSingleProduct runs in dry-run mode for both customized and non-customized products", async () => {
  const customProd = shopifySyncMockData.products[0];
  const standardProd = shopifySyncMockData.products[1];

  const customResult = await syncSingleProduct(customProd, { dryRun: true });
  assertStrict.equal(customResult.success, true);
  assertStrict.equal(customResult.dryRun, true);
  assertStrict.equal(customResult.metafieldSet, true);
  assertStrict.equal(customResult.assetsUploadedCount, 2);
  assertStrict.equal(customResult.variantsCount, 2);

  const standardResult = await syncSingleProduct(standardProd, { dryRun: true });
  assertStrict.equal(standardResult.success, true);
  assertStrict.equal(standardResult.dryRun, true);
  assertStrict.equal(standardResult.metafieldSet, false);
  assertStrict.equal(standardResult.assetsUploadedCount, 0);
  assertStrict.equal(standardResult.variantsCount, 1);
});

test("runShopifySync batch handles multiple products in dry-run mode", async () => {
  const batchResult = await runShopifySync(shopifySyncMockData, { dryRun: true });

  assertStrict.equal(batchResult.jobId, "mock-shopify-sync-job-1");
  assertStrict.equal(batchResult.totalProducts, 2);
  assertStrict.equal(batchResult.successfulProducts, 2);
  assertStrict.equal(batchResult.failedProducts, 0);
  assertStrict.equal(batchResult.totalAssetsUploaded, 2);
  assertStrict.equal(batchResult.results.length, 2);
});

test("runMockShopifySync produces independent mock result matching contract", async () => {
  const result = await runMockShopifySync(shopifySyncMockData);

  assertStrict.equal(result.totalProducts, 2);
  assertStrict.equal(result.successfulProducts, 2);
  assertStrict.equal(result.totalAssetsUploaded, 2);
  assertStrict.ok(result.results[0].productId?.startsWith("gid://shopify/Product/"));
  assertStrict.equal(result.results[0].metafieldSet, true);
  assertStrict.equal(result.results[1].metafieldSet, false);
});

test("getShopifySyncRunner selects mock runner in mock environment and real runner otherwise", () => {
  const mockRunner = getShopifySyncRunner("mock");
  const prodRunner = getShopifySyncRunner("production");
  const devRunner = getShopifySyncRunner("development");

  assertStrict.equal(mockRunner, runMockShopifySync);
  assertStrict.equal(prodRunner, runShopifySync);
  assertStrict.equal(devRunner, runShopifySync);
});

test("syncSingleProduct fails gracefully when no gateway is provided in non-dry-run mode", async () => {
  const customProd = shopifySyncMockData.products[0];
  const result = await syncSingleProduct(customProd, { dryRun: false });

  assertStrict.equal(result.success, false);
  assertStrict.ok(result.error?.includes("ShopifyGateway is required"));
});

test("syncSingleProduct records product write time when the gateway write fails", async () => {
  const gateway: ShopifyGateway = {
    async createProduct() {
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error("OAuth endpoint unavailable");
    },
    async createVariants() {
      return { createdCount: 0 };
    },
    async uploadFile() {
      return { fileId: "unused", shopifyCdnUrl: "https://cdn.shopify.com/unused" };
    },
    async setProductMetafield() {
      return { success: true };
    },
  };

  const result = await syncSingleProduct(shopifySyncMockData.products[1], { gateway });

  assertStrict.equal(result.success, false);
  assertStrict.ok((result.timings?.productWriteMs ?? 0) >= 5);
});

test("syncSingleProduct coordinates required operations through an injected ShopifyGateway", async () => {
  const operationsCalled: string[] = [];
  const metafields = new Map<string, { type: string; value: string }>();
  let createdStatus: string | undefined;
  let createdCategory: string | undefined;
  let createdMetafields: unknown;

  const fakeHiepGateway = {
    async createProduct(input: { title: string; status?: string; category?: string; metafields?: readonly unknown[] }) {
      operationsCalled.push(`createProduct:${input.title}`);
      createdStatus = input.status;
      createdCategory = input.category;
      createdMetafields = input.metafields;
      return { productId: "gid://shopify/Product/hiep-123", productHandle: "hiep-handle" };
    },
    async createVariants(productId: string, variants: readonly unknown[]) {
      operationsCalled.push(`createVariants:${productId}:${variants.length}`);
      return { createdCount: variants.length };
    },
    async uploadFile(input: { filename: string }) {
      operationsCalled.push(`uploadFile:${input.filename}`);
      return {
        fileId: "gid://shopify/File/hiep-f1",
        shopifyCdnUrl: `https://cdn.shopify.com/files/${input.filename}`,
      };
    },
    async setProductMetafield(input: { namespace: string; key: string; type: string; value: string }) {
      operationsCalled.push(`setMetafield:${input.namespace}.${input.key}`);
      metafields.set(`${input.namespace}.${input.key}`, {
        type: input.type,
        value: input.value,
      });
      return { success: true, metafieldId: "gid://shopify/Metafield/hiep-m1" };
    },
  };

  const customProd: ShopifySyncProductInput = {
    ...shopifySyncMockData.products[0],
    category: "gid://shopify/TaxonomyCategory/hg-3-2",
    metafields: [{ namespace: "shopify", key: "color-pattern", type: "list.metaobject_reference", value: '["gid://shopify/Metaobject/1"]' }],
    aeo: {
      quickSummary: "A grounded handbag summary.",
      faq: [{ question: "What is shown?", answer: "A personalized handbag." }],
      jsonLd: SAMPLE_AEO_JSON_LD,
    },
  };
  const result = await syncSingleProduct(customProd, { gateway: fakeHiepGateway });

  assertStrict.equal(result.success, true);
  assertStrict.equal(result.productId, "gid://shopify/Product/hiep-123");
  assertStrict.equal(result.metafieldSet, true);
  assertStrict.equal(result.assetsUploadedCount, 2);
  assertStrict.equal(createdStatus, "DRAFT");
  assertStrict.equal(createdCategory, "gid://shopify/TaxonomyCategory/hg-3-2");
  assertStrict.deepEqual(createdMetafields, customProd.metafields);

  assertStrict.ok(operationsCalled.some((op) => op.startsWith("createProduct")));
  assertStrict.ok(
    operationsCalled.some((op) => op.startsWith("createVariants:gid://shopify/Product/hiep-123:2")),
  );
  assertStrict.ok(operationsCalled.some((op) => op.startsWith("uploadFile")));
  assertStrict.ok(operationsCalled.includes("setMetafield:custom.amazon_customizer"));
  assertStrict.deepEqual(metafields.get("custom.amazon_asin"), {
    type: "single_line_text_field",
    value: "B0CHILD001",
  });
  assertStrict.deepEqual(metafields.get("custom.amazon_parent_asin"), {
    type: "single_line_text_field",
    value: "B0PARENT01",
  });
  assertStrict.equal(
    metafields.get("custom.aeo_suite_html")?.type,
    "multi_line_text_field",
  );
  assertStrict.match(
    metafields.get("custom.aeo_suite_html")?.value ?? "",
    /A grounded handbag summary\./,
  );
  assertStrict.deepEqual(metafields.get("custom.aeo_json_ld"), {
    type: "json",
    value: SAMPLE_AEO_JSON_LD,
  });
  assertStrict.equal(typeof result.timings?.productWriteMs, "number");
  assertStrict.equal(typeof result.timings?.variantsMs, "number");
  assertStrict.equal(typeof result.timings?.assetUploadMs, "number");
  assertStrict.equal(typeof result.timings?.metafieldMs, "number");
  assertStrict.equal(typeof result.timings?.totalMs, "number");
});

test("syncSingleProduct rejects products with missing Amazon ASIN metadata before writing", async () => {
  let productWrites = 0;
  const gateway: ShopifyGateway = {
    async createProduct() {
      productWrites += 1;
      return { productId: "unused", productHandle: "unused" };
    },
    async createVariants() {
      return { createdCount: 0 };
    },
    async uploadFile() {
      return { fileId: "unused", shopifyCdnUrl: "https://cdn.shopify.com/unused" };
    },
    async setProductMetafield() {
      return { success: true };
    },
  };
  const invalidProduct: ShopifySyncProductInput = {
    ...shopifySyncMockData.products[1],
    amazonAsin: undefined,
  };

  const result = await syncSingleProduct(invalidProduct, { gateway });

  assertStrict.equal(result.success, false);
  assertStrict.equal(result.reconciliationRequired, false);
  assertStrict.match(result.error ?? "", /custom\.amazon_asin/);
  assertStrict.equal(productWrites, 0);
});

test("syncSingleProduct requires both Amazon ASIN metafields after a customized product write", async () => {
  const gateway: ShopifyGateway = {
    async createProduct() {
      throw new Error("createProduct must not run for an existing customized product");
    },
    async updateProduct(input) {
      return {
        productId: input.productId,
        productHandle: "asin-failure",
        createdVariantsCount: shopifySyncMockData.products[0].variants?.length ?? 0,
      };
    },
    async createVariants() {
      return { createdCount: 0 };
    },
    async uploadFile(input) {
      return {
        fileId: `gid://shopify/File/${input.filename}`,
        shopifyCdnUrl: `https://cdn.shopify.com/${input.filename}`,
      };
    },
    async setProductMetafield(input) {
      return { success: input.key !== "amazon_parent_asin" };
    },
  };

  const result = await syncSingleProduct(shopifySyncMockData.products[0], {
    gateway,
    existingProductId: "gid://shopify/Product/asin-failure",
  });

  assertStrict.equal(result.success, false);
  assertStrict.equal(result.reconciliationRequired, true);
  assertStrict.match(result.error ?? "", /custom\.amazon_parent_asin/);
});

test("syncSingleProduct updates the mapped Shopify product instead of creating a duplicate", async () => {
  const operationsCalled: string[] = [];
  const gateway: ShopifyGateway = {
    async createProduct() {
      throw new Error("createProduct must not run for an existing source key");
    },
    async updateProduct(input) {
      operationsCalled.push(`update:${input.productId}`);
      assertStrict.equal(input.status, "DRAFT");
      return {
        productId: input.productId,
        productHandle: "existing-product",
        createdVariantsCount: input.variants?.length ?? 0,
      };
    },
    async createVariants() {
      throw new Error("createVariants must not run after an exact update");
    },
    async uploadFile(input) {
      return {
        fileId: `gid://shopify/File/${input.filename}`,
        shopifyCdnUrl: `https://cdn.shopify.com/${input.filename}`,
      };
    },
    async setProductMetafield(input) {
      operationsCalled.push(`metafield:${input.key}:${input.type}:${input.value}`);
      return { success: true };
    },
  };

  const result = await syncSingleProduct(shopifySyncMockData.products[1], {
    gateway,
    existingProductId: "gid://shopify/Product/123",
  });

  assertStrict.equal(result.success, true);
  assertStrict.deepEqual(operationsCalled, [
    "update:gid://shopify/Product/123",
    "metafield:amazon_asin:single_line_text_field:B0STD00002",
    "metafield:amazon_parent_asin:single_line_text_field:B0PARENT02",
  ]);
});

test("syncSingleProduct fails when Shopify does not persist every requested variant", async () => {
  const gateway: ShopifyGateway = {
    async createProduct() {
      return {
        productId: "gid://shopify/Product/partial",
        productHandle: "partial",
        createdVariantsCount: 1,
      };
    },
    async createVariants() {
      return { createdCount: 0 };
    },
    async uploadFile() {
      return { fileId: "unused", shopifyCdnUrl: "https://cdn.shopify.com/unused" };
    },
    async setProductMetafield() {
      return { success: true };
    },
  };

  const result = await syncSingleProduct(shopifySyncMockData.products[0], { gateway });

  assertStrict.equal(result.success, false);
  assertStrict.equal(result.reconciliationRequired, true);
  assertStrict.match(result.error ?? "", /variants incomplete/i);
  assertStrict.equal(typeof result.timings?.productWriteMs, "number");
  assertStrict.equal(typeof result.timings?.totalMs, "number");
});

test("syncSingleProduct leverages uploadFilesBatch and deduplicates asset URLs", async () => {
  const operationsCalled: string[] = [];
  let batchInputsCount = 0;

  const batchGateway = {
    async createProduct(input: { title: string }) {
      operationsCalled.push(`createProduct:${input.title}`);
      return { productId: "gid://shopify/Product/batch-123", productHandle: "batch-handle" };
    },
    async createVariants(productId: string, variants: readonly unknown[]) {
      operationsCalled.push(`createVariants:${productId}:${variants.length}`);
      return { createdCount: variants.length };
    },
    async uploadFile(_input: { filename: string }) {
      throw new Error("uploadFile should not be called when uploadFilesBatch is provided");
    },
    async uploadFilesBatch(inputs: readonly { originalSource: string; filename: string }[]) {
      operationsCalled.push(`uploadFilesBatch:${inputs.length}`);
      batchInputsCount = inputs.length;
      return inputs.map((item, idx) => ({
        fileId: `gid://shopify/MediaImage/batch-${idx + 1}`,
        shopifyCdnUrl: `https://cdn.shopify.com/files/${item.filename}`,
        originalSource: item.originalSource,
      }));
    },
    async setProductMetafield(input: { namespace: string; key: string }) {
      operationsCalled.push(`setMetafield:${input.namespace}.${input.key}`);
      return { success: true, metafieldId: "gid://shopify/Metafield/batch-m1" };
    },
  };

  const customProd: ShopifySyncProductInput = {
    ...shopifySyncMockData.products[0],
    customization: {
      ...shopifySyncMockData.products[0].customization,
      hasCustomization: true,
      assets: [
        { url: "https://example.com/asset-1.png", friendlyFileName: "asset-1.png", alt: "A1" },
        { url: "https://example.com/asset-1.png", friendlyFileName: "asset-1-dup.png", alt: "A1-dup" },
        { url: "https://example.com/asset-2.png", friendlyFileName: "asset-2.png", alt: "A2" },
      ],
    },
  };

  const result = await syncSingleProduct(customProd, {
    gateway: batchGateway as unknown as ShopifyGateway,
  });

  assertStrict.equal(result.success, true);
  assertStrict.equal(result.productId, "gid://shopify/Product/batch-123");
  assertStrict.equal(batchInputsCount, 2);
  assertStrict.equal(result.assetsUploadedCount, 2);
  assertStrict.ok(operationsCalled.some((op) => op.startsWith("uploadFilesBatch:2")));
  assertStrict.ok(!operationsCalled.some((op) => op.startsWith("uploadFile:")));
});

test("syncSingleProduct does not start a Shopify mutation after cancellation", async () => {
  const controller = new AbortController();
  let mutationCalls = 0;
  const gateway: ShopifyGateway = {
    createProduct: async () => {
      mutationCalls += 1;
      return { productId: "product-1", productHandle: "product-1" };
    },
    createVariants: async () => ({ createdCount: 0 }),
    uploadFile: async () => ({
      fileId: "gid://shopify/MediaImage/cancelled-test",
      shopifyCdnUrl: "https://example.test/file.jpg",
    }),
    setProductMetafield: async () => ({ success: true }),
  };
  controller.abort();

  const result = await syncSingleProduct(shopifySyncMockData.products[0], {
    gateway,
    signal: controller.signal,
  });

  assertStrict.equal(result.success, false);
  assertStrict.equal(mutationCalls, 0);
  assertStrict.match(result.error ?? "", /cancelled/i);
});

test("syncSingleProduct retries assets omitted from a partial batch response", async () => {
  const individuallyUploaded: string[] = [];
  const gateway = {
    async createProduct() {
      return { productId: "gid://shopify/Product/partial-assets", productHandle: "partial-assets" };
    },
    async createVariants(_productId: string, variants: readonly unknown[]) {
      return { createdCount: variants.length };
    },
    async uploadFilesBatch(inputs: readonly { originalSource: string; filename: string }[]) {
      const first = inputs[0];
      return first
        ? [{
            fileId: "gid://shopify/MediaImage/batch-first",
            shopifyCdnUrl: `https://cdn.shopify.com/files/${first.filename}`,
            originalSource: first.originalSource,
          }]
        : [];
    },
    async uploadFile(input: { originalSource: string; filename: string }) {
      individuallyUploaded.push(input.originalSource);
      return {
        fileId: "gid://shopify/MediaImage/retried",
        shopifyCdnUrl: `https://cdn.shopify.com/files/${input.filename}`,
      };
    },
    async setProductMetafield() {
      return { success: true, metafieldId: "gid://shopify/Metafield/partial-assets" };
    },
  };
  const product: ShopifySyncProductInput = {
    ...shopifySyncMockData.products[0],
    customization: {
      ...shopifySyncMockData.products[0].customization,
      hasCustomization: true,
      assets: [
        { url: "https://example.com/asset-1.png", friendlyFileName: "asset-1.png" },
        { url: "https://example.com/asset-2.png", friendlyFileName: "asset-2.png" },
      ],
    },
  };

  const result = await syncSingleProduct(product, {
    gateway: gateway as unknown as ShopifyGateway,
  });

  assertStrict.equal(result.success, true);
  assertStrict.equal(result.assetsUploadedCount, 2);
  assertStrict.deepEqual(individuallyUploaded, ["https://example.com/asset-2.png"]);
});

test("compactCustomizerConfigForMetafield safely compacts large customizer configs under 128KB Shopify limit", () => {
  // Generate a mock customizer config mimicking large Amazon Nurse bags (>200KB)
  const optionGroups = Array.from({ length: 10 }, (_, gIndex) => ({
    id: `group-${gIndex}`,
    label: `Choose Custom Option ${gIndex}`,
    type: "OptionChooserComponent",
    required: true,
    defaultOptionId: `opt-${gIndex}-0`,
    instructions: "Please choose one option",
    options: Array.from({ length: 20 }, (_, oIndex) => ({
      id: `opt-${gIndex}-${oIndex}`,
      label: `Option Design Label ${oIndex}`,
      price: { raw: "$0.00", amount: 0, currency: "USD" },
      isAvailable: true,
      overlayImage: {
        url: `https://m.media-amazon.com/images/overlay-${gIndex}-${oIndex}.png`,
        width: 2000,
        height: 2000,
        alt: `Overlay description for group ${gIndex} option ${oIndex}`,
        friendlyFileName: `friendly-file-name-${gIndex}-${oIndex}.png`,
      },
      thumbnailImage: {
        url: `https://m.media-amazon.com/images/thumb-${gIndex}-${oIndex}.png`,
        width: 800,
        height: 800,
        alt: `Thumbnail description for group ${gIndex} option ${oIndex}`,
        friendlyFileName: `thumbnail-file-name-${gIndex}-${oIndex}.png`,
      },
    })),
  }));

  const mockLargeConfig: Record<string, unknown> = {
    hasCustomization: true,
    shopifyProductId: "gid://shopify/Product/123",
    surfaces: [
      {
        id: "surface-1",
        label: "Front Mockup",
        previewUrl: "https://m.media-amazon.com/images/surface-front.png",
      },
    ],
    optionGroups,
    assets: Array.from({ length: 200 }, (_, i) => ({
      url: `https://m.media-amazon.com/images/asset-${i}.png`,
      alt: `Asset ${i}`,
    })),
    rawConfig: {
      redundantData: "x".repeat(30000),
    },
  };

  const initialBytes = Buffer.byteLength(JSON.stringify(mockLargeConfig), "utf8");
  assertStrict.ok(initialBytes > 131072, `Initial payload should exceed 128KB, got ${initialBytes} bytes`);

  const compacted = compactCustomizerConfigForMetafield(mockLargeConfig);
  const compactedBytes = Buffer.byteLength(JSON.stringify(compacted), "utf8");

  assertStrict.ok(
    compactedBytes <= 131072,
    `Compacted payload must be <= 131072 bytes (128KB), got ${compactedBytes} bytes`,
  );
  assertStrict.equal((compacted.optionGroups as any[]).length, 10);
  assertStrict.equal((compacted.surfaces as any[]).length, 1);
  assertStrict.equal(compacted.hasCustomization, true);
  // Verify image URLs are preserved
  const firstOpt = (compacted.optionGroups as any[])[0].options[0];
  assertStrict.equal(firstOpt.overlayImage.url, "https://m.media-amazon.com/images/overlay-0-0.png");
  assertStrict.equal(firstOpt.thumbnailImage.url, "https://m.media-amazon.com/images/thumb-0-0.png");
});

test("rollbackProductSync deletes product when deleteProduct is supported and cleans managed media files", async () => {
  const deletedProductIds: string[] = [];
  const deletedFileIds: string[] = [];

  const fakeGateway: ShopifyGateway = {
    async createProduct() {
      throw new Error("unused");
    },
    async createVariants() {
      return { createdCount: 0 };
    },
    async uploadFile() {
      throw new Error("unused");
    },
    async setProductMetafield() {
      return { success: true };
    },
    async deleteProduct(id: string) {
      deletedProductIds.push(id);
      return { success: true };
    },
    async deleteFiles(input: { fileIds: readonly string[] }) {
      deletedFileIds.push(...input.fileIds);
      return { deletedFileIds: input.fileIds };
    },
  };

  const result = await rollbackProductSync(fakeGateway, {
    productId: "gid://shopify/Product/fail-999",
    managedResources: {
      mediaIds: ["gid://shopify/MediaImage/101", "gid://shopify/MediaImage/102"],
      tags: ["ffp-source:asin123"],
    },
    reason: "Partial write failure during variant creation",
  });

  assertStrict.equal(result.productId, "gid://shopify/Product/fail-999");
  assertStrict.equal(result.rolledBack, true);
  assertStrict.equal(result.actionTaken, "deleted");
  assertStrict.deepEqual(deletedProductIds, ["gid://shopify/Product/fail-999"]);
  assertStrict.deepEqual(deletedFileIds, ["gid://shopify/MediaImage/101", "gid://shopify/MediaImage/102"]);
});

test("rollbackProductSync falls back to archiving as DRAFT when deleteProduct is not supported", async () => {
  let updatedProductPayload: any = null;

  const fakeGateway: ShopifyGateway = {
    async createProduct() {
      throw new Error("unused");
    },
    async createVariants() {
      return { createdCount: 0 };
    },
    async uploadFile() {
      throw new Error("unused");
    },
    async setProductMetafield() {
      return { success: true };
    },
    async updateProduct(input) {
      updatedProductPayload = input;
      return {
        productId: input.productId,
        productHandle: "draft-handle",
      };
    },
  };

  const result = await rollbackProductSync(fakeGateway, {
    productId: "gid://shopify/Product/fail-888",
    reason: "Network timeout during metafield write",
  });

  assertStrict.equal(result.productId, "gid://shopify/Product/fail-888");
  assertStrict.equal(result.rolledBack, true);
  assertStrict.equal(result.actionTaken, "archived");
  assertStrict.equal(updatedProductPayload?.status, "DRAFT");
  assertStrict.equal(updatedProductPayload?.title, "[Rollback Draft]");
});

test("rollbackProductSync respects archiveOnly flag even if deleteProduct is available", async () => {
  let deleteCalled = false;
  let updateCalled = false;

  const fakeGateway: ShopifyGateway = {
    async createProduct() {
      throw new Error("unused");
    },
    async createVariants() {
      return { createdCount: 0 };
    },
    async uploadFile() {
      throw new Error("unused");
    },
    async setProductMetafield() {
      return { success: true };
    },
    async deleteProduct() {
      deleteCalled = true;
      return { success: true };
    },
    async updateProduct(input) {
      updateCalled = true;
      return { productId: input.productId, productHandle: "handle" };
    },
  };

  const result = await rollbackProductSync(fakeGateway, {
    productId: "gid://shopify/Product/safe-archive",
    archiveOnly: true,
  });

  assertStrict.equal(deleteCalled, false);
  assertStrict.equal(updateCalled, true);
  assertStrict.equal(result.actionTaken, "archived");
});

test("rollbackProductSync rejects missing productId", async () => {
  const fakeGateway: ShopifyGateway = {
    async createProduct() {
      throw new Error("unused");
    },
    async createVariants() {
      return { createdCount: 0 };
    },
    async uploadFile() {
      throw new Error("unused");
    },
    async setProductMetafield() {
      return { success: true };
    },
  };

  const result = await rollbackProductSync(fakeGateway, {
    productId: "",
  });

  assertStrict.equal(result.rolledBack, false);
  assertStrict.equal(result.actionTaken, "none");
  assertStrict.ok(result.error?.includes("productId is required"));
});

test("fromCustomizationNormalizerProduct keeps Size before Wallet for PreAureum handbag preset", () => {
  const walletOption = "Would you like to purchase a matching Leather Long Wallet?";
  const adapted = fromCustomizationNormalizerProduct({
    id: "preaureum-hb-1",
    asin: "B0PREAUR01",
    parentAsin: "B0PREAUR00",
    title: "Christmas Cat Leather Handbag",
    preset: "preaureum_handbag_wallet_v1",
    variants: [
      {
        id: "preaureum_handbag_wallet_v1:MD:NW",
        sku: "AMZ-PRE-HB-MD-NW",
        options: {
          [walletOption]: "No, thank you",
          Size: 'Medium (11.4" W x 7.9" H x 4.7" D)',
        },
        price: { raw: "$48.90", amount: 48.9, currency: "USD" },
      },
      {
        id: "preaureum_handbag_wallet_v1:MD:WW",
        sku: "AMZ-PRE-HB-MD-WW",
        options: {
          [walletOption]: "Yes, I want to",
          Size: 'Medium (11.4" W x 7.9" H x 4.7" D)',
        },
        price: { raw: "$74.90", amount: 74.9, currency: "USD" },
      },
    ],
  } as unknown as CrawlProduct);

  assertStrict.deepEqual(
    adapted.variants?.[0]?.optionValues?.map((option) => option.optionName),
    ["Size", walletOption],
  );
  assertStrict.equal(adapted.variants?.[0]?.price, "48.90");
  assertStrict.equal(adapted.variants?.[1]?.price, "74.90");
});

test("fromCustomizationNormalizerProduct keeps Choose Your Size and existing AMZ-ASIN-HASH8 SKU formula for Chillgen presets", () => {
  const adapted = fromCustomizationNormalizerProduct({
    id: "chillgen-kr-1",
    asin: "B0CHILL901",
    parentAsin: "B0CHILL900",
    title: "Rustic Kitchen Runner Mat Set",
    preset: "chillgen_kitchen_runner_v1",
    variants: [
      {
        id: "chillgen_kitchen_runner_v1:XS",
        sku: "AMZ-CHILL-KR-XS",
        sourceAsin: null,
        options: { "Choose Your Size": 'XS - 20"x31"' },
        price: { raw: "$30.90", amount: 30.9, currency: "USD" },
      },
      {
        id: "chillgen_kitchen_runner_v1:SET2",
        sku: "AMZ-CHILL-KR-SET2",
        sourceAsin: null,
        options: { "Choose Your Size": "Rug Set 2 (XS + L)" },
        price: { raw: "$76.90", amount: 76.9, currency: "USD" },
      },
    ],
  } as unknown as CrawlProduct);

  assertStrict.deepEqual(
    adapted.variants?.map((v) => v.optionValues),
    [
      [{ optionName: "Choose Your Size", name: 'XS - 20"x31"' }],
      [{ optionName: "Choose Your Size", name: "Rug Set 2 (XS + L)" }],
    ],
  );
  assertStrict.equal(adapted.variants?.[0]?.price, "30.90");
  assertStrict.equal(adapted.variants?.[1]?.price, "76.90");
  assertStrict.match(adapted.variants?.[0]?.sku ?? "", /^AMZ-B0CHILL901-[A-F0-9]{8}$/);
  assertStrict.match(adapted.variants?.[1]?.sku ?? "", /^AMZ-B0CHILL901-[A-F0-9]{8}$/);
  assertStrict.notEqual(adapted.variants?.[0]?.sku, adapted.variants?.[1]?.sku);
});

test("prepareShopifySyncProduct prunes orphaned conditionalRules targeting removed option choosers", () => {
  const prepared = prepareShopifySyncProduct({
    title: "Christmas Cat Leather Handbag",
    descriptionHtml: "<p>Festive cat artwork.</p>",
    amazonAsin: "B0PREAUR01",
    amazonParentAsin: "B0PREAUR00",
    customizerAuditStatus: "verified_custom",
    variants: [
      {
        sku: "AMZ-PRE-HB-MD",
        price: "48.90",
        optionValues: [{ optionName: "Size", name: 'Medium (11.4" W x 7.9" H x 4.7" D)' }],
      },
    ],
    customization: {
      hasCustomization: true,
      optionGroups: [],
      pricing: { currencyCode: "USD", paidOptionGroups: [] },
      textInputs: [{ id: "custom-name", type: "TextInputComponent", label: "Enter Your Name", required: true }],
      conditionalRules: [
        {
          ownerComponentId: "custom-name",
          dependentId: "custom-name",
          matcher: {
            matcherType: "ChoiceMatcher",
            componentIdentifier: "removed-size-chooser",
            choiceIds: ["medium-choice"],
          },
        },
      ],
      componentTypes: { "custom-name": "TextInputComponent" },
    } as unknown as ShopifySyncProductInput["customization"],
  });

  assertStrict.deepEqual((prepared.customization as Record<string, unknown>)?.conditionalRules, []);
});

test("syncSingleProduct derives real filename extension from asset URL when friendlyFileName is missing", async () => {
  const uploadedFilenames: string[] = [];
  const fakeGateway: ShopifyGateway = {
    async createProduct() {
      return { productId: "gid://shopify/Product/1001", productHandle: "test-handbag", createdVariantsCount: 1 };
    },
    async createVariants() {
      return { createdCount: 1 };
    },
    async uploadFile(input) {
      uploadedFilenames.push(input.filename ?? "");
      return { shopifyCdnUrl: `https://cdn.shopify.com/${input.filename}`, fileId: "gid://shopify/MediaImage/1" };
    },
    async uploadFilesBatch(inputs) {
      return inputs.map((input, idx) => {
        uploadedFilenames.push(input.filename ?? "");
        return {
          originalSource: input.originalSource,
          shopifyCdnUrl: `https://cdn.shopify.com/${input.filename}`,
          fileId: `gid://shopify/MediaImage/${idx + 1}`,
        };
      });
    },
    async setProductMetafield() {
      return { success: true };
    },
  };

  const result = await syncSingleProduct(
    {
      title: "Paisley Leather Handbag",
      descriptionHtml: "<p>Paisley artwork.</p>",
      amazonAsin: "B0HTFH5HYW",
      amazonParentAsin: "B0HTFH5HY0",
      customizerAuditStatus: "verified_custom",
      variants: [{ sku: "AMZ-HB-MD", price: "48.90", optionValues: [{ optionName: "Size", name: "Medium" }] }],
      customization: {
        hasCustomization: true,
        assets: [
          { url: "https://m.media-amazon.com/images/S/gestalt/48cf68a93af9d6a1330b31bc355c4253.jpg", roles: ["base"] },
          { url: "https://m.media-amazon.com/images/S/gestalt/eddfc64e3ed0135174a54d7e88aab9ee.jpg", roles: ["thumbnail"] },
        ],
        optionGroups: [],
        textInputs: [{ id: "name", type: "TextInputComponent", label: "Add The Name", required: true }],
      } as unknown as ShopifySyncProductInput["customization"],
    },
    { dryRun: false, gateway: fakeGateway },
  );

  assertStrict.equal(result.success, true);
  assertStrict.deepEqual(uploadedFilenames, [
    "48cf68a93af9d6a1330b31bc355c4253.jpg",
    "eddfc64e3ed0135174a54d7e88aab9ee.jpg",
  ]);
});



