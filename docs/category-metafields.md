# Shopify category metafields and Google Shopping through MCP

## Scope and contract

Amazon/Etsy classification and Auto SEO jobs in every store use the selected Shopify taxonomy category. No store-specific attribute names, bedding schema, or industry defaults are configured. Auto SEO uses its own category task without changing collections or product type.

Use the preloaded fields for the selected leaf or call `job_inspect_category` (`job_get_category_metafields` in the legacy workflow). The service loads category-constrained standard templates, active product definitions, current values for existing products and store-owned reference choices. `variantEvidence` exposes individual offered options only for this task.

The server builds optional `attributeEvidence` from explicit specifications in the matched Product Profile, then structured product details and listing text. Profile declarations take priority. Conflicting seller details, inactive fields, unknown choices and unsupported cardinalities yield no fallback. Only exact store choices, English labels, the field ID and the origin of the fact enter this evidence. Source wording stays out of the prompt and cannot supply product copy or pricing.

For example, an explicitly flexible book cover can establish `Soft`. A leather material name or a gift recipient alone establishes neither binding nor readership. A matching field and set of IDs can stand on their own without image or variant citations. At submission the server can fill an empty field marked `missing` from an unambiguous fact. It saves the decision and its English reason for review. Revalidation only uses previously approved facts.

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

## Google product category

The sync worker derives a single numeric [Google product category](https://support.google.com/merchants/answer/6324436) from the approved Shopify taxonomy ID. It writes the product metafield `mm-google-shopping.google_product_category`. For example, `me-1-3` maps to `543543` (Media > Books > Print Books). Variant condition and MPN remain separate. Channel mappings and publication settings are unchanged.

Unknown IDs, different existing Google categories and legacy `google_product_type` overrides suppress this write. The Auto SEO publisher freezes the mapped value with the approval and checks the live product before and after writing. A new manual override blocks stale approvals. Google category changes do not advance the SEO content version.

The offline ID map in `gateway/seo-worker/taxonomy/shopify-to-google.json` comes from [Shopify Product Taxonomy v2026-08](https://github.com/Shopify/product-taxonomy/releases/tag/v2026-08), distributed with the adjacent MIT license. For a refresh, verify the release asset checksum, unpack `integrations.google.shopify_2026-08_to_google_2021-09-21.en.json.gz` and project `mappings[0].rules` into a sorted dictionary. Strip `gid://shopify/TaxonomyCategory/` from each input category ID and keep the single output category ID as a string. Check the output IDs against the [English Google taxonomy](https://www.google.com/basepages/producttype/taxonomy-with-ids.en-US.txt). The current map contains 14,528 entries.

## API references

- [Category-constrained metafield definitions](https://shopify.dev/docs/api/admin-graphql/2026-07/queries/metafieldDefinitions)
- [Standard metafield templates](https://shopify.dev/docs/api/admin-graphql/2026-07/queries/standardMetafieldDefinitionTemplates)
- [Link metafields to product options and reference metaobjects](https://shopify.dev/docs/apps/build/product-merchandising/products-and-collections/metafield-linked)
