# Category metafields through Codex MCP

## Scope and contract

Amazon/Etsy classification and Auto SEO jobs in every store use the selected Shopify taxonomy category. No store-specific attribute names, bedding schema, or industry defaults are configured. Auto SEO uses its own category task without changing collections or product type.

After choosing a leaf category, call `job_get_category_metafields`. The service loads all pages of category-constrained standard templates and active product definitions, current values (for an existing product), and store-owned reference choices. `variantEvidence` exposes individual offered options only for this task.

Submit `classification.categoryMetafields` with `version: 1`, `categoryId`, `sourceHash`, and one entry per returned field. Each entry has `id`, `decision` (`set`, `keep`, `missing`), `values`, `imageIds`, `variantIds`, and `reason`. `set` requires evidence; reference values must be exact IDs from this store's supplied choices. Never infer material, treatment, care or performance from appearance. Size labels may establish offered sizes. A readable product label in an image may substantiate its explicit facts.

Auto SEO submits the same assessment in `category: { taxonomyCategoryId, reason, categoryMetafields }` instead of `classification`. Missing or invalid categories/assessments block new worker submissions. Taxonomy search and attribute reads are available for both task types.

The server adds definition metadata, current/proposed serialized values and choice labels to the saved Review. Codex cannot select arbitrary namespaces, types or serialized write payloads. Every field must be assessed, including fields whose value cannot be established. Missing and unverified values remain unchanged.

## Review and sync

The crawler Review displays the old value, proposed value, decision and reason. Editing the collection/product type preserves this assessment. New worker submissions require the complete assessment. Existing saved reviews without it retain compatibility and are not silently backfilled.

Auto SEO's manual and policy-approved Reviews preserve the same server checkpoint. The publisher requires its approved category assessment to match that checkpoint, freezes category/attribute writes with the approved SEO, refreshes definitions/current values before writing and reads back the actual category and metafields afterward. The shared contract in `src/shared/shopify-category-review.ts` is used by the backend and Review UI; no gateway runtime code is imported into the browser.

Category-only changes are not treated as an SEO no-op: they are written and reconciled even when the canonical SEO content is unchanged. Categories/attributes are outside the existing SEO ledger's field set and SEO rollback scope; category-only writes retain the SEO version. Their approved assessment and writes remain in the durable publish operation. This preserves historical SEO hashes without a field-set migration.

On approved sync the pipeline reads the catalog/current values again. Store, category, definitions, choices and baseline changes block the write. Retries can recognize already-applied target values. Only validated `set` entries are included with the product's category in its create/update mutation; missing/keep entries never produce writes or deletions. The assessment participates in the pipeline checksum, so changed approved attributes cannot be skipped as an unchanged product.

## Setup and supported values

By default the gateway can enable standard category definitions and create missing store choices during catalog loading. Set `autoActivate: false` on the service for read-only inspection. Inactive templates or unavailable choices are reported as setup blockers. Denied metaobject reads block catalog loading.

For `shopify.color-pattern`, each standard color swatch needs a list of color references and a separate pattern reference. The gateway follows [Shopify's color pattern schema](https://shopify.dev/docs/apps/build/product-merchandising/products-and-collections/metafield-linked), creates missing single-color swatches with the Solid pattern, then reads the store catalog again. Creating swatches requires `write_metaobjects`. Existing entries are reused. The worker can only select confirmed store IDs backed by product evidence. If creation fails, the service retries missing choices on a later load. A new assessment is needed for products reviewed before choices became available.

Supported writes include existing metaobject references, text, booleans and numbers with recognized validations. Unknown types/validations remain visible and must be reported missing. Semantic evidence still requires Codex review: ID/type validation cannot prove that a material claim is true.

No Shopify records, production jobs or VPS deployments are changed by implementing this code.

## API references

- [Category-constrained metafield definitions](https://shopify.dev/docs/api/admin-graphql/2026-07/queries/metafieldDefinitions)
- [Standard metafield templates](https://shopify.dev/docs/api/admin-graphql/2026-07/queries/standardMetafieldDefinitionTemplates)
- [Link metafields to product options and reference metaobjects](https://shopify.dev/docs/apps/build/product-merchandising/products-and-collections/metafield-linked)
