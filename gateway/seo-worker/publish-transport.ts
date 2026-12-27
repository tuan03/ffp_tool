import { z } from "zod";

import { GatewayError } from "../errors";
import type { GatewayDispatcher } from "../dispatcher";
import type { ShopifySeoSnapshotReader } from "../seo-versioning/shopify-snapshot-reader";

import { SeoWorkerError } from "./protocol";
import type { SeoPublishTransport } from "./publish-worker";
import { revalidateCategoryMetafields } from "./category-metafields";
import type { CategoryMetafieldContext } from "./category-metafields";
import { buildGoogleShoppingMetafields, mergeMetafieldWrites } from "./google-shopping-metafields";
import { GOOGLE_CATEGORY_KEY } from "./google-product-category";
import type { TaxonomyCategoryCandidate } from "./product-classification";
import { revalidateAutoSeoTags } from "./auto-seo-tags";
import type { AutoSeoTagContext } from "./auto-seo-tags";

export function createSeoPublishTransport(dispatcher: Pick<GatewayDispatcher, "dispatch">,
  snapshotReader?: ShopifySeoSnapshotReader, now: () => Date = () => new Date(), categoryServices?: {
    readonly load: (storeId: string, categoryId: string, productId?: string) => Promise<CategoryMetafieldContext>;
    readonly resolve: (storeId: string, categoryId: string) => Promise<TaxonomyCategoryCandidate | null>;
    readonly tags?: (storeId: string, productId: string) => Promise<AutoSeoTagContext>;
  }): SeoPublishTransport {
  return {
    async read(op, phase = "BEFORE") {
      const id = `gid://shopify/Product/${op.productId}`;
      const response = await dispatcher.dispatch({ storeId: op.storeId, operation: "products.get", payload: { id } });
      if (!response.success) throw new SeoWorkerError("SOURCE_UNAVAILABLE");
      const parsed = z.object({ product: z.object({ title: z.string(), descriptionHtml: z.string().optional(), updatedAt: z.string(),
        category: z.object({ id: z.string() }).nullable().optional(),
        tags: z.array(z.string()).optional(),
        seo: z.object({ title: z.string().optional(), description: z.string().optional() }).optional(),
        images: z.array(z.object({ id: z.string(), altText: z.string().optional() })).optional() }).nullable() }).parse(response.data);
      const product = parsed.product;
      if (!product) throw new SeoWorkerError("PRODUCT_DELETED");
      if (phase === "BEFORE" && op.fields.tagging) {
        if (JSON.stringify(op.fields.tags) !== JSON.stringify(op.fields.tagging.tags)) throw new SeoWorkerError("AUTO_SEO_TAGS_INVALID");
        if (!categoryServices?.tags) throw new SeoWorkerError("AUTO_SEO_TAGS_UNAVAILABLE");
        revalidateAutoSeoTags(op.fields.tagging, await categoryServices.tags(op.storeId, op.productId));
      }
      if (phase === "BEFORE" && op.fields.categoryAssessment) {
        if (!categoryServices) throw new SeoWorkerError("CATEGORY_METAFIELDS_UNAVAILABLE");
        const category = await categoryServices.resolve(op.storeId, op.fields.category ?? "");
        if (!category?.isLeaf || category.id !== op.fields.category) throw new SeoWorkerError("CLASSIFICATION_TAXONOMY_INVALID");
        const current = await categoryServices.load(op.storeId, category.id, id);
        if (current.preserveGoogleProductCategory && op.fields.metafields?.some(field =>
          field.namespace === "mm-google-shopping" && field.key === GOOGLE_CATEGORY_KEY)) {
          throw new SeoWorkerError("CATEGORY_METAFIELDS_STALE");
        }
        revalidateCategoryMetafields(op.fields.categoryAssessment.categoryMetafields, current);
      }
      const versionResponse = await dispatcher.dispatch({ storeId: op.storeId, operation: "metafields.get", payload: { ownerId: id, namespace: "custom", key: "seo_version" } });
      if (!versionResponse.success) throw new SeoWorkerError("SOURCE_UNAVAILABLE");
      const remoteVersion = z.object({ value: z.string().nullable(), type: z.string().optional() }).parse(versionResponse.data);
      const seoVersion = remoteVersion.value === null ? 0 : Number(remoteVersion.value);
      if (!Number.isSafeInteger(seoVersion) || seoVersion < 0 || (remoteVersion.value !== null && (!/^\d+$/.test(remoteVersion.value) || remoteVersion.type !== "number_integer"))) throw new SeoWorkerError("INVALID_SEO_VERSION");
      const metafields = op.fields.metafields ? await Promise.all(op.fields.metafields.map(async expected => {
        const field = await dispatcher.dispatch({ storeId: op.storeId, operation: "metafields.get", payload: { ownerId: id, namespace: expected.namespace, key: expected.key } });
        if (!field.success) throw new SeoWorkerError("SOURCE_UNAVAILABLE");
        const actual = z.object({ value: z.string().nullable(), type: z.string().optional() }).parse(field.data);
        return { ...expected, type: actual.type ?? "", value: actual.value ?? "" };
      })) : undefined;
      const snapshot = op.basedOnVersionId == null ? undefined : await snapshotReader?.readSnapshot({
        storeId: op.storeId,
        shopifyProductGid: id,
        capturedAtUtc: now().toISOString(),
        source: phase === "AFTER" ? "POST_PUBLISH" : "PRE_PUBLISH",
      });
      return { version: product.updatedAt, seoVersion, ...(snapshot ? { snapshot } : {}), fields: { title: product.title, descriptionHtml: product.descriptionHtml ?? "",
        ...(op.fields.category ? { category: product.category?.id ?? "" } : {}),
        ...(op.fields.tags ? { tags: product.tags ?? [] } : {}),
        seo: { title: product.seo?.title ?? (op.fields.seo.title === product.title ? product.title : ""), description: product.seo?.description ?? "" },
        ...(op.fields.images ? { images: op.fields.images.map(expected => {
          const image = product.images?.find(image => image.id === expected.id);
          if (!image) throw new SeoWorkerError("SOURCE_IMAGE_MISSING");
          return { id: expected.id, altText: image.altText ?? "" };
        }) } : {}), ...(metafields ? { metafields } : {}),
      } };
    },
    async write(op) {
      const googleShoppingPlan = buildGoogleShoppingMetafields({
        categoryId: op.fields.category ?? op.fields.categoryAssessment?.taxonomyCategoryId,
        categoryMetafields: op.fields.categoryAssessment?.categoryMetafields,
        storeId: op.storeId,
        title: op.fields.title,
      });
      // A retry must use the approved Google category, even after a taxonomy upgrade.
      const productMetafields = mergeMetafieldWrites(
        op.fields.metafields ?? [],
        googleShoppingPlan.fallbackCategoryMetafields,
        googleShoppingPlan.productMetafields.filter(field => field.key !== GOOGLE_CATEGORY_KEY),
      );
      try {
        const response = await dispatcher.dispatch({ storeId: op.storeId, operation: "products.update", mode: "apply", requestId: `seo-publish-${op.id}`,
          payload: { id: `gid://shopify/Product/${op.productId}`, expectedUpdatedAt: op.sourceVersion,
            product: { title: op.fields.title, descriptionHtml: op.fields.descriptionHtml, seo: op.fields.seo,
              ...(op.fields.category ? { categoryId: op.fields.category } : {}),
              ...(op.fields.tags ? { tags: op.fields.tags } : {}),
              ...(op.fields.images ? { images: op.fields.images } : {}),
              ...(productMetafields.length ? { metafields: productMetafields } : {}) } } });
        if (!response.success) throw new SeoWorkerError("PUBLISH_WRITE_UNCONFIRMED");

        if (googleShoppingPlan.variantMetafields.length > 0) {
          const updatedProduct = z.object({
            product: z.object({
              variants: z.array(z.object({ id: z.string().min(1) })).optional(),
            }).nullable().optional(),
          }).safeParse(response.data);
          const variantIds = updatedProduct.success
            ? [...new Set((updatedProduct.data.product?.variants ?? []).map((variant) => variant.id))]
            : [];
          if (variantIds.length > 0) {
            const entries = variantIds.flatMap((ownerId) =>
              googleShoppingPlan.variantMetafields.map((field) => ({
                ownerId,
                namespace: field.namespace,
                key: field.key,
                type: field.type,
                value: field.value,
              })),
            );
            await dispatcher.dispatch({
              storeId: op.storeId,
              operation: "metafields.set",
              mode: "apply",
              requestId: `seo-publish-${op.id}:gmc-variants`,
              payload: { metafields: entries },
            });
          }
        }
      } catch (error) {
        // Only definite local input rejection is safe to mark as not written.
        // Network, Shopify user errors and partial writes remain uncertain.
        if (error instanceof GatewayError && error.code === "SHOPIFY_INVALID_INPUT" && !error.reconciliationRequired) {
          throw new SeoWorkerError("PUBLISH_INPUT_REJECTED");
        }
        throw error;
      }
    },
  };
}
