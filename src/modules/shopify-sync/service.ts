import { removeTechnicalProductTags } from "../../shared/product-tags";

import { buildAeoMetafields, validateAeoInput } from "./aeo-metafields";
import { projectShopifyVariantOptions } from "./variant-options";
import { projectEtsyPersonalizationVariants } from "./etsy-personalization-variants";
import type {
  CreateProductInput,
  CreateProductOutput,
  CreateVariantItem,
  CreateVariantsOutput,
  SetMetafieldInput,
  SetMetafieldOutput,
  ShopifyGateway,
  ShopifyManagedResources,
  ShopifySyncBatchInput,
  ShopifySyncBatchOutput,
  ShopifySyncOptions,
  ShopifySyncProductInput,
  ShopifySyncProductResult,
  UploadFileInput,
  UploadFileOutput,
  UpdateProductInput,
  UpdateProductOutput,
  ShopifyVersionConflictDetails,
  RollbackSyncInput,
  RollbackSyncResult,
  SyncedShopifyVariantSummary,
} from "./types";

const AMAZON_ASIN_PATTERN = /^[A-Z0-9]{10}$/;
const ETSY_LISTING_ID_PATTERN = /^\d{6,20}$/;

function isEtsySyncProduct(product: ShopifySyncProductInput): boolean {
  return (
    product.sourcePlatform === "etsy" ||
    Boolean(product.etsyListingId && ETSY_LISTING_ID_PATTERN.test(product.etsyListingId.trim())) ||
    Boolean(product.sourceKey?.toLowerCase().startsWith("etsy:"))
  );
}

function requireAmazonAsin(value: string | undefined, metafieldName: string): string {
  const normalized = value?.trim().toUpperCase() ?? "";
  if (!AMAZON_ASIN_PATTERN.test(normalized)) {
    throw new Error(`Customized product requires a valid ${metafieldName} ASIN.`);
  }
  return normalized;
}

function requireEtsyListingId(product: ShopifySyncProductInput): string {
  const direct = product.etsyListingId?.trim() ?? "";
  if (ETSY_LISTING_ID_PATTERN.test(direct)) return direct;
  const fromSourceKey = product.sourceKey?.toLowerCase().startsWith("etsy:")
    ? product.sourceKey.slice("etsy:".length).trim()
    : "";
  if (ETSY_LISTING_ID_PATTERN.test(fromSourceKey)) return fromSourceKey;
  throw new Error("Etsy product requires a valid numeric custom.etsy_listing_id.");
}

function resolveEtsyListingUrl(product: ShopifySyncProductInput, listingId: string): string {
  const candidate = product.etsyListingUrl?.trim() || product.sourceUrl?.trim() || "";
  if (candidate && /^https?:\/\//i.test(candidate)) {
    return candidate;
  }
  return `https://www.etsy.com/listing/${listingId}`;
}

export function createDryRunGateway(): ShopifyGateway {
  return {
    async createProduct(input: CreateProductInput): Promise<CreateProductOutput> {
      const slug = input.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      return {
        productId: "gid://shopify/Product/dry-run-preview-id",
        productHandle: slug || "dry-run-preview-handle",
        createdVariantsCount: input.variants?.length ?? 0,
        variants: input.variants?.map((variant, index) => ({
          id: `gid://shopify/ProductVariant/dry-run-${index + 1}`,
          sku: variant.sku ?? null,
        })),
      };
    },

    async updateProduct(input: UpdateProductInput): Promise<UpdateProductOutput> {
      return {
        productId: input.productId,
        productHandle: "dry-run-preview-handle",
        createdVariantsCount: input.variants?.length ?? 0,
        variants: input.variants?.map((variant, index) => ({
          id: `gid://shopify/ProductVariant/dry-run-${index + 1}`,
          sku: variant.sku ?? null,
        })),
      };
    },

    async createVariants(
      _productId: string,
      variants: readonly CreateVariantItem[],
    ): Promise<CreateVariantsOutput> {
      return {
        createdCount: variants.length,
        variants: variants.map((variant, index) => ({
          id: `gid://shopify/ProductVariant/dry-run-${index + 1}`,
          sku: variant.sku ?? null,
        })),
      };
    },

    async uploadFile(input: UploadFileInput): Promise<UploadFileOutput> {
      return {
        fileId: "gid://shopify/File/dry-run-id",
        shopifyCdnUrl: `https://cdn.shopify.com/s/files/dry-run/${input.filename}`,
      };
    },

    async setProductMetafield(_input: SetMetafieldInput): Promise<SetMetafieldOutput> {
      return {
        success: true,
        metafieldId: "gid://shopify/Metafield/dry-run-id",
      };
    },
    async deleteProductMetafield() {
      return { success: true };
    },
  };
}

/** Pure preflight shared by the service and workers, before uploads or write permits. */
export function validateEtsyVariantLimits(product: ShopifySyncProductInput, limits: {
  readonly maxProductOptions: number; readonly maxProductVariants: number;
}): void {
  if (!product.etsyVariantProjection) return;
  const count = product.variants?.length ?? 0;
  const axes = product.options?.length ?? 0;
  if (!Number.isSafeInteger(limits.maxProductOptions) || limits.maxProductOptions < 1 ||
      !Number.isSafeInteger(limits.maxProductVariants) || limits.maxProductVariants < 1) {
    throw new Error("ETSY_PERSONALIZATION_LIMITS_REQUIRED: Không đọc được giới hạn biến thể của store.");
  }
  if (count > limits.maxProductVariants || axes > limits.maxProductOptions) {
    throw new Error(`ETSY_PERSONALIZATION_LIMIT_EXCEEDED: Dự kiến ${count} biến thể / ${axes} nhóm; store cho phép ${limits.maxProductVariants} biến thể / ${limits.maxProductOptions} nhóm. Cần xử lý trong SEO Review.`);
  }
}

export function prepareShopifySyncProduct(product: ShopifySyncProductInput): ShopifySyncProductInput {
  const prepared = isEtsySyncProduct(product) ? projectEtsyPersonalizationVariants(product) : projectShopifyVariantOptions(product);
  if (prepared.syncBlockers && prepared.syncBlockers.length > 0) {
    throw new Error(`Product sync blocked: ${prepared.syncBlockers.join("; ")}`);
  }
  const isEtsy = isEtsySyncProduct(prepared);
  if (isEtsy) {
    const etsyListingId = requireEtsyListingId(prepared);
    const etsyListingUrl = resolveEtsyListingUrl(prepared, etsyListingId);
    if (prepared.customizerAuditStatus === "error") {
      throw new Error("Etsy personalization has unmapped required fields and cannot be synced until resolved.");
    }
    validateAeoInput(prepared.aeo);
    if (prepared.customizerAuditStatus === "verified_static" && prepared.customization) {
      throw new Error("verified_static products must not retain customization JSON.");
    }
    if (prepared.customizerAuditStatus === "verified_custom" && !prepared.customization) {
      throw new Error("verified_custom products require customization JSON.");
    }
    return {
      ...prepared,
      sourcePlatform: "etsy",
      etsyListingId,
      etsyListingUrl,
    };
  }
  if (prepared.sourcePlatform === "manual") {
    if (!/^manual:[a-f0-9]{32}$/.test(prepared.sourceKey ?? "") || prepared.customization) {
      throw new Error("Manual uploads require a valid source key and no customization form.");
    }
  } else {
    requireAmazonAsin(prepared.amazonAsin, "custom.amazon_asin");
    requireAmazonAsin(prepared.amazonParentAsin, "custom.amazon_parent_asin");
  }
  validateAeoInput(prepared.aeo);
  if (prepared.customizerAuditStatus === "verified_static" && prepared.customization) {
    throw new Error("verified_static products must not retain customization JSON.");
  }
  if (prepared.customizerAuditStatus === "verified_custom" && !prepared.customization) {
    throw new Error("verified_custom products require customization JSON.");
  }
  if (prepared.customizerAuditStatus === "error" && prepared.customization) {
    throw new Error("error audit status must not expose unresolved customization JSON.");
  }
  if (prepared.customization) {
    return {
      ...prepared,
      customization: sanitizeOrphanedConditionalRules(
        prepared.customization as unknown as Record<string, unknown>,
      ) as unknown as ShopifySyncProductInput["customization"],
    };
  }
  return prepared;
}

function sanitizeOrphanedConditionalRules(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const rules = config.conditionalRules;
  if (!Array.isArray(rules) || rules.length === 0) {
    return { ...config };
  }
  const activeChooserIds = new Set<string>();
  const activeChoiceIds = new Set<string>();
  const collectGroups = (groups: unknown): void => {
    if (!Array.isArray(groups)) return;
    for (const entry of groups) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const group = entry as Record<string, unknown>;
      if (typeof group.id === "string" && group.id.trim()) {
        activeChooserIds.add(group.id);
      }
      if (Array.isArray(group.options)) {
        for (const option of group.options) {
          if (option && typeof option === "object" && !Array.isArray(option)) {
            const optionId = (option as Record<string, unknown>).id;
            if (typeof optionId === "string" && optionId.trim()) {
              activeChoiceIds.add(optionId);
            }
          }
        }
      }
    }
  };
  collectGroups(config.optionGroups);
  collectGroups(config.fontGroups);
  collectGroups(config.colorGroups);
  if (config.pricing && typeof config.pricing === "object" && !Array.isArray(config.pricing)) {
    collectGroups((config.pricing as Record<string, unknown>).paidOptionGroups);
  }
  const componentTypes =
    config.componentTypes && typeof config.componentTypes === "object" && !Array.isArray(config.componentTypes)
      ? (config.componentTypes as Record<string, unknown>)
      : undefined;
  const hasComponentTypes = Boolean(componentTypes && Object.keys(componentTypes).length > 0);

  const keptRules = rules.filter((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const rule = entry as Record<string, unknown>;
    const ownerId = typeof rule.ownerComponentId === "string" ? rule.ownerComponentId : "";
    const dependentId = typeof rule.dependentId === "string" ? rule.dependentId : "";
    if (hasComponentTypes && componentTypes) {
      if (ownerId && !(ownerId in componentTypes)) return false;
      if (dependentId && !(dependentId in componentTypes)) return false;
    }
    const matcher = rule.matcher && typeof rule.matcher === "object" && !Array.isArray(rule.matcher)
      ? (rule.matcher as Record<string, unknown>)
      : undefined;
    if (matcher) {
      const matcherComponent = typeof matcher.componentIdentifier === "string" ? matcher.componentIdentifier : "";
      if (matcherComponent) {
        if (!activeChooserIds.has(matcherComponent)) return false;
        if (hasComponentTypes && componentTypes && !(matcherComponent in componentTypes)) return false;
      }
      if (Array.isArray(matcher.choiceIds) && matcher.choiceIds.length > 0) {
        const allChoicesExist = matcher.choiceIds.every(
          (choiceId) => typeof choiceId === "string" && activeChoiceIds.has(choiceId),
        );
        if (!allChoicesExist) return false;
      }
    }
    return true;
  });

  if (keptRules.length === rules.length) {
    return { ...config };
  }
  return {
    ...config,
    conditionalRules: keptRules,
  };
}

export function replaceUrlsInObject(
  target: unknown,
  replacements: ReadonlyMap<string, string>,
): unknown {
  if (typeof target === "string") {
    return replacements.get(target) || target;
  }
  if (Array.isArray(target)) {
    return target.map((item) => replaceUrlsInObject(item, replacements));
  }
  if (target && typeof target === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(target)) {
      output[key] = replaceUrlsInObject(value, replacements);
    }
    return output;
  }
  return target;
}

export function compactCustomizerConfigForMetafield(config: Record<string, unknown>): Record<string, unknown> {
  const getByteLength = (val: unknown): number => {
    try {
      const s = typeof val === "string" ? val : JSON.stringify(val);
      if (typeof Buffer !== "undefined") {
        return Buffer.byteLength(s, "utf8");
      }
      return new TextEncoder().encode(s).length;
    } catch {
      return 0;
    }
  };

  const SHOPIFY_MAX_METAFIELD_BYTES = 131072; // 128 KB hard limit
  const SAFETY_BUFFER_BYTES = 118000; // ~115 KB safe threshold

  let current = { ...config };
  let serialized = JSON.stringify(current);
  if (getByteLength(serialized) <= SAFETY_BUFFER_BYTES) {
    return current;
  }

  // Level 1: Prune duplicate arrays and redundant internal trees
  // - assets: duplicate image list (surfaces and optionGroups already contain direct Shopify CDN URLs)
  // - rawConfig: raw Amazon payload copy
  // - componentParent, componentTypes, fingerprint: internal crawler debugging trees
  const {
    assets: _discardedAssets,
    rawConfig: _raw,
    componentParent: _cp,
    componentTypes: _ct,
    fingerprint: _fp,
    ...level1
  } = current;

  current = level1;
  serialized = JSON.stringify(current);
  if (getByteLength(serialized) <= SAFETY_BUFFER_BYTES) {
    return current;
  }

  // Level 2: Prune option boilerplate (friendlyFileName, alt, dimensions, zero-price raw strings)
  if (Array.isArray(current.optionGroups)) {
    const prunedOptionGroups = (current.optionGroups as readonly Record<string, unknown>[]).map((group) => {
      if (!group || typeof group !== "object") return group;
      const opts = Array.isArray(group.options)
        ? (group.options as readonly Record<string, unknown>[]).map((opt) => {
            if (!opt || typeof opt !== "object") return opt;
            const cleanOpt: Record<string, unknown> = {
              id: opt.id,
              label: opt.label,
            };
            if (opt.isAvailable !== undefined) {
              cleanOpt.isAvailable = opt.isAvailable;
            }
            if (opt.price && typeof opt.price === "object") {
              const p = opt.price as { amount?: number; currency?: string };
              if (p.amount && p.amount > 0) {
                cleanOpt.price = { amount: p.amount, ...(p.currency ? { currency: p.currency } : {}) };
              }
            }
            if (opt.overlayImage && typeof opt.overlayImage === "object") {
              const img = opt.overlayImage as { url?: string };
              if (img.url) {
                cleanOpt.overlayImage = { url: img.url };
              }
            }
            if (opt.thumbnailImage && typeof opt.thumbnailImage === "object") {
              const img = opt.thumbnailImage as { url?: string };
              if (img.url) {
                cleanOpt.thumbnailImage = { url: img.url };
              }
            }
            return cleanOpt;
          })
        : group.options;

      return {
        id: group.id,
        label: group.label,
        type: group.type,
        required: group.required,
        defaultOptionId: group.defaultOptionId,
        instructions: group.instructions || undefined,
        options: opts,
      };
    });

    current = {
      ...current,
      optionGroups: prunedOptionGroups,
    };
  }

  serialized = JSON.stringify(current);
  if (getByteLength(serialized) <= SHOPIFY_MAX_METAFIELD_BYTES) {
    return current;
  }

  // Level 3: If still exceeding 128KB, drop thumbnailImage when overlayImage exists
  if (Array.isArray(current.optionGroups)) {
    const compactOptionGroups = (current.optionGroups as readonly Record<string, unknown>[]).map((group) => {
      if (!group || !Array.isArray(group.options)) return group;
      return {
        ...group,
        options: group.options.map((opt: Record<string, unknown>) => {
          if (opt && opt.overlayImage && opt.thumbnailImage) {
            const { thumbnailImage: _ti, ...leanOpt } = opt;
            return leanOpt;
          }
          return opt;
        }),
      };
    });

    current = {
      ...current,
      optionGroups: compactOptionGroups,
    };
  }

  return current;
}

export async function syncSingleProduct(
  product: ShopifySyncProductInput,
  options: ShopifySyncOptions = {},
): Promise<ShopifySyncProductResult> {
  const syncStartedAt = Date.now();
  let productWriteMs = 0;
  let variantsMs = 0;
  let assetUploadMs = 0;
  let metafieldMs = 0;
  const getTimings = () => ({
    productWriteMs,
    variantsMs,
    assetUploadMs,
    metafieldMs,
    totalMs: Date.now() - syncStartedAt,
  });
  const dryRun = Boolean(options.dryRun);
  const warnings: string[] = [];
  const throwIfCancelled = (): void => {
    if (options.signal?.aborted) {
      throw new DOMException("Shopify sync was cancelled.", "AbortError");
    }
  };

  let gateway: ShopifyGateway;
  let writtenProduct: CreateProductOutput | undefined;
  let hasAttemptedProductWrite = false;

  if (options.gateway) {
    gateway = options.gateway;
  } else if (dryRun) {
    gateway = createDryRunGateway();
  } else {
    return {
      success: false,
      sourceId: product.id,
      title: product.title,
      variantsCount: 0,
      mediaCount: product.media?.length || 0,
      assetsUploadedCount: 0,
      metafieldSet: false,
      dryRun: false,
      warnings,
      error:
        "ShopifyGateway is required. Please provide a ShopifyGateway implementation via options.gateway.",
      timings: getTimings(),
    };
  }

  try {
    throwIfCancelled();
    product = prepareShopifySyncProduct(product);
    const isEtsy = isEtsySyncProduct(product);
    if (isEtsy && product.etsyVariantProjection && !dryRun) {
      if (!gateway.getVariantLimits) throw new Error("ETSY_PERSONALIZATION_LIMITS_REQUIRED: Cần đọc giới hạn Shopify trước khi sync.");
      validateEtsyVariantLimits(product, await gateway.getVariantLimits());
    }
    const amazonAsin = isEtsy || product.sourcePlatform === "manual" ? undefined : requireAmazonAsin(product.amazonAsin, "custom.amazon_asin");
    const amazonParentAsin = isEtsy || product.sourcePlatform === "manual"
      ? undefined
      : requireAmazonAsin(product.amazonParentAsin, "custom.amazon_parent_asin");
    const etsyListingId = isEtsy ? requireEtsyListingId(product) : undefined;
    const etsyListingUrl = isEtsy && etsyListingId ? resolveEtsyListingUrl(product, etsyListingId) : undefined;

    // 1. Create Product & Media Gallery & Options/Variants
    const productWriteInput = {
      ...(product.etsyVariantProjection ? { variantIdentity: "etsy-personalization-v1" as const } : {}),
      title: product.title,
      descriptionHtml: product.descriptionHtml,
      handle: product.handle,
      seo: product.seo,
      vendor: product.vendor,
      productType: product.productType,
      category: product.category,
      metafields: product.metafields,
      tags: removeTechnicalProductTags(product.tags ?? []),
      collectionsToJoin: product.collectionsToJoin,
      media: product.media,
      variants: product.variants,
    };
    const productWriteStartedAt = Date.now();
    try {
      if (options.existingProductId) {
        if (!gateway.updateProduct) {
          throw new Error("ShopifyGateway does not support updating an existing product.");
        }
        const expectedUpdatedAt = options.sourceShopifyUpdatedAt ?? options.expectedUpdatedAt;
        hasAttemptedProductWrite = true;
        writtenProduct = await gateway.updateProduct({
          productId: options.existingProductId,
          previousManagedResources: options.existingManagedResources,
          expectedUpdatedAt,
          force: options.force,
          ...productWriteInput,
          status: "DRAFT",
        });
      } else {
        throwIfCancelled();
        hasAttemptedProductWrite = true;
        writtenProduct = await gateway.createProduct({
          ...productWriteInput,
          status: "DRAFT",
        });
      }
    } finally {
      productWriteMs = Date.now() - productWriteStartedAt;
    }

    // 2. Create Variants (if not already bulk-created by createProduct)
    const variantsStartedAt = Date.now();
    let variantsCount = writtenProduct.createdVariantsCount ?? 0;
    let syncedVariants: readonly SyncedShopifyVariantSummary[] = writtenProduct.variants ?? [];
    if (!options.existingProductId && variantsCount === 0 && product.variants && product.variants.length > 0) {
      throwIfCancelled();
      const variantResult = await gateway.createVariants(
        writtenProduct.productId,
        product.variants,
      );
      variantsCount = variantResult.createdCount;
      if (variantResult.variants && variantResult.variants.length > 0) {
        syncedVariants = variantResult.variants;
      }
    }
    const expectedVariantsCount = product.variants?.length ?? 0;
    if (expectedVariantsCount > 0 && variantsCount !== expectedVariantsCount) {
      throw new Error(
        `Shopify variants incomplete: synchronized ${variantsCount}/${expectedVariantsCount}.`,
      );
    }
    variantsMs = Date.now() - variantsStartedAt;

    // 3. Process Customization if present
    let assetsUploadedCount = 0;
    let metafieldSet = false;

    if (product.customization && product.customization.hasCustomization) {
      const assetUploadStartedAt = Date.now();
      const rawAssets = product.customization.assets || [];
      const replacements = new Map<string, string>();

      // Deduplicate assets by valid URL to avoid uploading duplicates
      const uniqueUrlMap = new Map<string, (typeof rawAssets)[0]>();
      for (const asset of rawAssets) {
        if (asset.url && typeof asset.url === "string" && asset.url.trim() !== "") {
          const trimmedUrl = asset.url.trim();
          if (!uniqueUrlMap.has(trimmedUrl)) {
            uniqueUrlMap.set(trimmedUrl, asset);
          }
        }
      }
      const uniqueAssets = Array.from(uniqueUrlMap.values());

      const targetProductId = writtenProduct?.productId ?? "";
      const buildAssetAlt = (customAlt?: string) => {
        const prefix = customAlt && customAlt.trim() !== "" ? customAlt.trim() : "Customization Asset";
        return targetProductId ? `${prefix} | product:${targetProductId}` : prefix;
      };

      const buildAssetFilename = (
        asset: { readonly url: string; readonly friendlyFileName?: string },
        index: number,
      ): string => {
        if (asset.friendlyFileName && asset.friendlyFileName.trim() !== "") {
          return asset.friendlyFileName.trim();
        }
        try {
          const pathname = new URL(asset.url).pathname;
          const rawBase = pathname.split("/").filter(Boolean).pop() ?? "";
          const cleaned = rawBase.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
          if (cleaned && /\.[a-zA-Z0-9]{2,5}$/.test(cleaned)) {
            return cleaned;
          }
        } catch {
          // Fall back to generic filename below when URL cannot be parsed.
        }
        return `amzcustom-asset-${index + 1}.png`;
      };

      if (gateway.uploadFilesBatch && uniqueAssets.length > 0) {
        const BATCH_SIZE = 250;
        for (let i = 0; i < uniqueAssets.length; i += BATCH_SIZE) {
          const chunk = uniqueAssets.slice(i, i + BATCH_SIZE);
          try {
            throwIfCancelled();
            const batchOutputs = await gateway.uploadFilesBatch(
              chunk.map((a, idx) => ({
                originalSource: a.url,
                filename: buildAssetFilename(a, i + idx),
                alt: buildAssetAlt(a.alt),
              })),
            );

            batchOutputs.forEach((item, idx) => {
              const orig = item.originalSource || chunk[idx]?.url;
              if (item.shopifyCdnUrl && orig) {
                replacements.set(orig, item.shopifyCdnUrl);
              }
            });

            const missingAssets = chunk.filter((asset) => !replacements.has(asset.url));
            for (const [missingIdx, asset] of missingAssets.entries()) {
              try {
                throwIfCancelled();
                const uploaded = await gateway.uploadFile({
                  originalSource: asset.url,
                  filename: buildAssetFilename(asset, i + missingIdx),
                  alt: buildAssetAlt(asset.alt),
                });
                replacements.set(asset.url, uploaded.shopifyCdnUrl);
              } catch (singleErr: unknown) {
                const singleDetail =
                  singleErr instanceof Error ? singleErr.message : String(singleErr);
                warnings.push(
                  `Failed to retry customization asset ${asset.url}: ${singleDetail}`,
                );
              }
            }
          } catch (batchErr: unknown) {
            const errDetail =
              batchErr instanceof Error ? batchErr.message : String(batchErr);
            warnings.push(
              `Batch upload chunk failed (${errDetail}); falling back to single file uploads`,
            );
            for (const [chunkIdx, asset] of chunk.entries()) {
              try {
                throwIfCancelled();
                const uploaded = await gateway.uploadFile({
                  originalSource: asset.url,
                  filename: buildAssetFilename(asset, i + chunkIdx),
                  alt: buildAssetAlt(asset.alt),
                });
                replacements.set(asset.url, uploaded.shopifyCdnUrl);
              } catch (singleErr: unknown) {
                const singleDetail =
                  singleErr instanceof Error ? singleErr.message : String(singleErr);
                warnings.push(
                  `Failed to upload customization asset ${asset.url}: ${singleDetail}`,
                );
              }
            }
          }
        }
      } else {
        // Fallback to sequential uploads when uploadFilesBatch is not available
        for (const [assetIdx, asset] of uniqueAssets.entries()) {
          try {
            throwIfCancelled();
            const uploaded = await gateway.uploadFile({
              originalSource: asset.url,
              filename: buildAssetFilename(asset, assetIdx),
              alt: buildAssetAlt(asset.alt),
            });
            replacements.set(asset.url, uploaded.shopifyCdnUrl);
          } catch (uploadError: unknown) {
            const errDetail =
              uploadError instanceof Error ? uploadError.message : String(uploadError);
            warnings.push(
              `Failed to upload customization asset ${asset.url}: ${errDetail}`,
            );
          }
        }
      }

      assetsUploadedCount = replacements.size;
      assetUploadMs = Date.now() - assetUploadStartedAt;

      if (assetsUploadedCount < uniqueAssets.length) {
        const missingCount = uniqueAssets.length - assetsUploadedCount;
        if (assetsUploadedCount === 0 && uniqueAssets.length > 0) {
          throw new Error(
            `Customization assets failed: could not upload any of ${uniqueAssets.length} assets to Shopify.`,
          );
        }
        warnings.push(
          `Customization assets partially uploaded (${assetsUploadedCount}/${uniqueAssets.length}). ${missingCount} asset(s) retained original Amazon source URLs.`,
        );
      }

      // Reconstruct customizer config replacing old Amazon URLs with Shopify CDN URLs
      const baseConfig: Record<string, unknown> = {
        ...product.customization,
        hasCustomization: true,
        shopifyProductId: targetProductId,
        productId: targetProductId,
        assets: product.customization.assets,
        optionGroups: product.customization.optionGroups,
        pricing: product.customization.pricing,
        textInputs: product.customization.textInputs,
        surfaces: product.customization.surfaces,
        placements: product.customization.placements,
        product: product.customization.product,
        controlOrder: product.customization.controlOrder,
        formUrl: product.customization.formUrl,
        ...product.customization.rawConfig,
      };

      let finalConfig = replaceUrlsInObject(baseConfig, replacements) as Record<
        string,
        unknown
      >;
      finalConfig = sanitizeOrphanedConditionalRules(finalConfig);

      // Ensure customizer config fits safely within Shopify 128KB (131,072 bytes) limit
      finalConfig = compactCustomizerConfigForMetafield(finalConfig);
      const serializedValue = JSON.stringify(finalConfig);

      // 4. Set Metafield custom.amazon_customizer
      const customizationMetafieldStartedAt = Date.now();
      let lastMetaError: string | undefined;
      try {
        throwIfCancelled();
        const metaResult = await gateway.setProductMetafield({
          productId: writtenProduct.productId,
          namespace: "custom",
          key: "amazon_customizer",
          type: "json",
          value: serializedValue,
        });
        metafieldSet = metaResult.success;
      } catch (metaError: unknown) {
        lastMetaError =
          metaError instanceof Error ? metaError.message : String(metaError);
        warnings.push(`Failed to set custom.amazon_customizer metafield: ${lastMetaError}`);
      }
      if (!metafieldSet) {
        throw new Error(
          `Failed to set required custom.amazon_customizer metafield${lastMetaError ? `: ${lastMetaError}` : "."}`,
        );
      }
      metafieldMs += Date.now() - customizationMetafieldStartedAt;

    }

    if (["verified_static", "error"].includes(product.customizerAuditStatus ?? "") && options.existingProductId) {
      if (!gateway.deleteProductMetafield) {
        throw new Error("ShopifyGateway must support deleting stale customizer metafields for verified_static products.");
      }
      const deleteStartedAt = Date.now();
      const deleted = await gateway.deleteProductMetafield({
        productId: writtenProduct.productId,
        namespace: "custom",
        key: "amazon_customizer",
      });
      if (!deleted.success) throw new Error("Failed to remove stale custom.amazon_customizer metafield.");
      metafieldMs += Date.now() - deleteStartedAt;
    }

    if (product.customizerAuditStatus) {
      const auditStatusStartedAt = Date.now();
      const auditStatusResult = await gateway.setProductMetafield({
        productId: writtenProduct.productId,
        namespace: "custom",
        key: "audit_status",
        type: "single_line_text_field",
        value: product.customizerAuditStatus,
      });
      if (!auditStatusResult.success) throw new Error("Failed to set required custom.audit_status metafield.");
      metafieldSet = true;
      metafieldMs += Date.now() - auditStatusStartedAt;
    }

    if (isEtsy && etsyListingId && etsyListingUrl) {
      const etsyProductMetafields = [
        { key: "etsy_listing_id", value: etsyListingId },
        { key: "etsy_listing_url", value: etsyListingUrl },
      ] as const;
      for (const etsyMetafield of etsyProductMetafields) {
        const etsyMetaStartedAt = Date.now();
        try {
          throwIfCancelled();
          const result = await gateway.setProductMetafield({
            productId: writtenProduct.productId,
            namespace: "custom",
            key: etsyMetafield.key,
            type: "single_line_text_field",
            value: etsyMetafield.value,
          });
          if (!result.success) {
            throw new Error(`Failed to set required custom.${etsyMetafield.key} metafield.`);
          }
          metafieldSet = true;
        } finally {
          metafieldMs += Date.now() - etsyMetaStartedAt;
        }
      }

      const variantsWithEtsyProductId = (product.variants ?? []).filter(
        (variant): variant is typeof variant & { readonly etsyProductId: string } =>
          typeof variant.etsyProductId === "string" && ETSY_LISTING_ID_PATTERN.test(variant.etsyProductId.trim()),
      );
      if (variantsWithEtsyProductId.length > 0) {
        const syncedVariantIdBySku = new Map<string, string>();
        for (const syncedVariant of syncedVariants) {
          if (syncedVariant.sku && syncedVariant.id) {
            syncedVariantIdBySku.set(syncedVariant.sku.trim(), syncedVariant.id);
          }
        }
        const singleFallbackVariantId =
          (product.variants?.length ?? 0) === 1
            ? (syncedVariants[0]?.id ?? writtenProduct.managedResources?.variantIds?.[0])
            : undefined;

        for (const variant of variantsWithEtsyProductId) {
          const matchedVariantId =
            (variant.sku ? syncedVariantIdBySku.get(variant.sku.trim()) : undefined) ??
            singleFallbackVariantId;
          if (!matchedVariantId) {
            throw new Error(
              `Cannot resolve Shopify variant GID for Etsy variant ${variant.etsyProductId} (SKU ${variant.sku ?? "unknown"}) to write custom.etsy_product_id.`,
            );
          }
          const variantMetaStartedAt = Date.now();
          try {
            throwIfCancelled();
            const variantMetaResult = await gateway.setProductMetafield({
              productId: writtenProduct.productId,
              ownerId: matchedVariantId,
              namespace: "custom",
              key: "etsy_product_id",
              type: "single_line_text_field",
              value: variant.etsyProductId.trim(),
            });
            if (!variantMetaResult.success) {
              throw new Error("Failed to set required variant custom.etsy_product_id metafield.");
            }
          } finally {
            metafieldMs += Date.now() - variantMetaStartedAt;
          }
        }
      }
    } else if (amazonAsin && amazonParentAsin) {
      const amazonMetafields = [
        { key: "amazon_asin", value: amazonAsin },
        { key: "amazon_parent_asin", value: amazonParentAsin },
      ] as const;
      for (const amazonMetafield of amazonMetafields) {
        const amazonMetafieldStartedAt = Date.now();
        try {
          throwIfCancelled();
          const amazonMetafieldResult = await gateway.setProductMetafield({
            productId: writtenProduct.productId,
            namespace: "custom",
            key: amazonMetafield.key,
            type: "single_line_text_field",
            value: amazonMetafield.value,
          });
          if (!amazonMetafieldResult.success) {
            throw new Error(
              `Failed to set required custom.${amazonMetafield.key} metafield.`,
            );
          }
        } finally {
          metafieldMs += Date.now() - amazonMetafieldStartedAt;
        }
      }
    }

    if (product.sourceKey) {
      const sourceMetafieldStartedAt = Date.now();
      throwIfCancelled();
      const sourceMetafield = await gateway.setProductMetafield({
        productId: writtenProduct.productId,
        namespace: "custom",
        key: "ffp_source_key",
        type: "json",
        value: JSON.stringify({ sourceKey: product.sourceKey }),
      });
      if (!sourceMetafield.success) {
        throw new Error("Failed to set required custom.ffp_source_key metafield.");
      }
      metafieldMs += Date.now() - sourceMetafieldStartedAt;
    }

    const aeoMetafields = buildAeoMetafields(writtenProduct.productId, product.aeo);
    for (const aeoMetafield of aeoMetafields) {
      const aeoMetafieldStartedAt = Date.now();
      try {
        throwIfCancelled();
        const aeoMetafieldResult = await gateway.setProductMetafield({
          ...aeoMetafield,
          productId: writtenProduct.productId,
        });
        if (!aeoMetafieldResult.success) {
          throw new Error(
            `Failed to set required ${aeoMetafield.namespace}.${aeoMetafield.key} metafield.`,
          );
        }
        metafieldSet = true;
      } finally {
        metafieldMs += Date.now() - aeoMetafieldStartedAt;
      }
    }

    if (product.variantMetafields && product.variantMetafields.length > 0) {
      const variantIds = [
        ...new Set([
          ...syncedVariants.map((variant) => variant.id).filter((id): id is string => typeof id === "string" && id.trim().length > 0),
          ...(writtenProduct.managedResources?.variantIds ?? []).filter((id): id is string => typeof id === "string" && id.trim().length > 0),
        ]),
      ];
      for (const variantId of variantIds) {
        for (const variantMetafield of product.variantMetafields) {
          const variantMetaStartedAt = Date.now();
          try {
            throwIfCancelled();
            const fieldType =
              variantMetafield.type === "json" ||
              variantMetafield.type === "multi_line_text_field" ||
              variantMetafield.type === "url"
                ? variantMetafield.type
                : "single_line_text_field";
            const result = await gateway.setProductMetafield({
              productId: writtenProduct.productId,
              ownerId: variantId,
              namespace: variantMetafield.namespace,
              key: variantMetafield.key,
              type: fieldType,
              value: variantMetafield.value,
            });
            if (!result.success) {
              throw new Error(
                `Failed to set variant ${variantMetafield.namespace}.${variantMetafield.key} metafield.`,
              );
            }
            metafieldSet = true;
          } finally {
            metafieldMs += Date.now() - variantMetaStartedAt;
          }
        }
      }
    }

    return {
      success: true,
      sourceId: product.id,
      productId: writtenProduct.productId,
      productHandle: writtenProduct.productHandle,
      title: product.title,
      variantsCount,
      mediaCount: product.media?.length || 0,
      assetsUploadedCount,
      metafieldSet,
      dryRun,
      warnings,
      managedResources: writtenProduct.managedResources,
      timings: getTimings(),
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const errObj = (err && typeof err === "object") ? (err as Record<string, unknown>) : undefined;
    const details = (errObj?.details && typeof errObj.details === "object")
      ? (errObj.details as Record<string, unknown>)
      : undefined;

    const extractedProductId =
      writtenProduct?.productId ??
      (typeof details?.createdProductId === "string" ? details.createdProductId : undefined) ??
      (typeof details?.updatedProductId === "string" ? details.updatedProductId : undefined) ??
      (typeof details?.productId === "string" ? details.productId : undefined) ??
      (typeof errObj?.createdProductId === "string" ? errObj.createdProductId : undefined) ??
      (typeof errObj?.productId === "string" ? errObj.productId : undefined) ??
      (() => {
        const match = typeof msg === "string" ? msg.match(/Product (?:created|updated) \((gid:\/\/shopify\/Product\/[^)]+)\)/) : null;
        return match ? match[1] : undefined;
      })();

    const errCode = typeof errObj?.code === "string" ? errObj.code : undefined;
    const isConflict = errCode === "SHOPIFY_VERSION_CONFLICT";
    const conflictDetails = isConflict
      ? ((details ?? errObj?.details ?? errObj) as ShopifyVersionConflictDetails)
      : undefined;

    const isPartialWrite =
      errObj?.code === "SHOPIFY_PARTIAL_WRITE" ||
      errObj?.code === "SHOPIFY_UNKNOWN_WRITE_STATE" ||
      details?.reconciliationRequired === true ||
      errObj?.reconciliationRequired === true;

    const isWriteNotStarted = !hasAttemptedProductWrite || (!writtenProduct && !extractedProductId && !isPartialWrite && details?.productWriteNotStarted === true);
    const reconciliationRequired =
      (!isWriteNotStarted && !isConflict) ||
      writtenProduct !== undefined ||
      isPartialWrite ||
      Boolean(extractedProductId);

    return {
      success: false,
      sourceId: product.id,
      productId: extractedProductId,
      productHandle: writtenProduct?.productHandle,
      title: product.title,
      variantsCount: 0,
      mediaCount: product.media?.length || 0,
      assetsUploadedCount: 0,
      metafieldSet: false,
      dryRun,
      warnings,
      error: msg,
      details: details ?? (isConflict ? conflictDetails : undefined),
      conflictDetails,
      reconciliationRequired,
      productWriteNotStarted: isWriteNotStarted,
      managedResources: writtenProduct?.managedResources ?? (details?.managedResources as ShopifyManagedResources | undefined),
      timings: getTimings(),
    };
  }
}

export async function runShopifySync(
  input: ShopifySyncBatchInput | readonly ShopifySyncProductInput[],
  options: ShopifySyncOptions = {},
): Promise<ShopifySyncBatchOutput> {
  const products = Array.isArray(input)
    ? input
    : (input as ShopifySyncBatchInput).products;
  const jobId = Array.isArray(input)
    ? undefined
    : (input as ShopifySyncBatchInput).jobId;

  const results: ShopifySyncProductResult[] = [];
  let successfulProducts = 0;
  let failedProducts = 0;
  let totalAssetsUploaded = 0;

  for (const product of products) {
    const res = await syncSingleProduct(product, options);
    results.push(res);
    if (res.success) {
      successfulProducts += 1;
      totalAssetsUploaded += res.assetsUploadedCount;
    } else {
      failedProducts += 1;
    }
  }

  return {
    jobId,
    totalProducts: products.length,
    successfulProducts,
    failedProducts,
    totalAssetsUploaded,
    results,
  };
}

export async function rollbackProductSync(
  gateway: ShopifyGateway,
  input: RollbackSyncInput,
): Promise<RollbackSyncResult> {
  const warnings: string[] = [];
  const deletedFileIds: string[] = [];

  if (!input.productId) {
    return {
      productId: "",
      rolledBack: false,
      actionTaken: "none",
      error: "productId is required to execute rollback.",
    };
  }

  // 1. Clean up managed media files if present
  if (input.managedResources?.mediaIds && input.managedResources.mediaIds.length > 0 && gateway.deleteFiles) {
    try {
      const delFilesRes = await gateway.deleteFiles({ fileIds: input.managedResources.mediaIds });
      deletedFileIds.push(...delFilesRes.deletedFileIds);
    } catch (err) {
      warnings.push(
        `Failed to clean up media files during rollback: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 2. Rollback product: delete if supported and not archive-only; otherwise archive
  if (!input.archiveOnly && gateway.deleteProduct) {
    try {
      const delRes = await gateway.deleteProduct(input.productId);
      return {
        productId: input.productId,
        rolledBack: delRes.success,
        actionTaken: "deleted",
        deletedFileIds,
        warnings,
      };
    } catch (err) {
      warnings.push(
        `deleteProduct failed during rollback (${err instanceof Error ? err.message : String(err)}); falling back to archive`,
      );
    }
  }

  // Fallback: archive the product to prevent it from appearing active on the storefront
  if (gateway.updateProduct) {
    try {
      await gateway.updateProduct({
        productId: input.productId,
        title: "[Rollback Draft]",
        descriptionHtml: "<p>Sync aborted due to partial failure</p>",
        status: "DRAFT",
        tags: ["ffp-rollback-draft"],
      });
      return {
        productId: input.productId,
        rolledBack: true,
        actionTaken: "archived",
        deletedFileIds,
        warnings,
      };
    } catch (err) {
      return {
        productId: input.productId,
        rolledBack: false,
        actionTaken: "none",
        deletedFileIds,
        warnings,
        error: `Failed to archive product during rollback: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    productId: input.productId,
    rolledBack: deletedFileIds.length > 0,
    actionTaken: deletedFileIds.length > 0 ? "cleaned_resources" : "none",
    deletedFileIds,
    warnings,
  };
}
