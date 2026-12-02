# Auto SEO search-intent tags

## Scope

Auto SEO now uses the same shared search-intent schema as Amazon/Etsy classification, for every store and industry. The worker must refresh its MCP contracts and job context. This does not enable automatic approval or publication; existing approval policy remains authoritative.

## Worker contract

1. View the complete gallery and finish the normal analysis/research/keyword steps.
2. Call `job_get_tag_context`. The read-only service loads the leased product's current tags, actual Shopify options and every page of its current collections. Old tag text is untrusted metadata, not evidence of themes or personalization.
3. Submit `tagging` alongside `draft`, `alts` and `category`:
   - `version: 1`, current `sourceHash`.
   - `personalization`: `hasVisibleCustomizationEvidence` (true for custom, false for static), `imageIds` containing only `firstImageId`, and a product-specific `reason`. Judge from the main image. A single plausible personal name, initials, date or number can indicate a buyer-editable slot when its placement and presentation fit personalization.
   - `searchIntents`: 9–50 distinct natural English phrases, each with `tag`, `intent`, viewed `imageIds` and `reason`. Cover the relevant buyer needs across product, theme, style, season, use and recipient, including confirmed personalization. Each tag has at most 6 words/60 characters.

Combine image-grounded motifs with actual offered formats, e.g. `cat quilt`, `cat comforter`, `cat duvet cover`. Scoped Shopify options and applicable store policies establish offered formats only; they cannot prove artwork themes, materials, performance or personalization. No mechanical permutation expansion, technical prefixes, ASINs, source codes, slogans or unsupported gift/recipient/season claims.

The server validates evidence IDs, rejects unsupported custom/personalized intent, lowercases/deduplicates discovery tags and derives final tags. The model cannot supply arbitrary protected or final tag lists. A positive visible-customization verdict also adds the compatibility tag `personalized`; a static verdict cannot introduce it. This verdict controls tags only, not Customizer JSON/audit writes.

## Preservation and replacement

- Preserve existing non-FFP namespaced operational tags and exact current tags needed by positive `TAG EQUALS` rules in the product's current Shopify collections.
- Replace other old discovery tags with the new intent-based set.
- Remove `asin:*`, `ffp-source:*` and legacy `seo:*` tags. Collections depending on these obsolete technical tags require operator correction rather than restoring forbidden tags.
- Complex tag rules are blocked for review instead of guessing their effects. A static verdict that conflicts with a collection's required personalization tag is blocked explicitly.
- No collection rules, prices, SKUs, brand, inventory or variant images are changed by this task. Existing automatic collection membership may naturally change when discovery tags are replaced; required current positive rules are preserved.

## Review and publication

Manual and policy-approved Auto SEO Reviews preserve the exact server checkpoint. The UI shows old/final tags, protected operational/collection tags and the reason/evidence for each intent. The publisher rejects altered or missing approved tag assessments, freezes the final tag set, rechecks current product tags/options/collection rules before writing and reads back actual Shopify tags afterward. Tag comparisons tolerate order and case differences.

New worker submissions require `tagging`. Existing saved reviews without a tag assessment remain readable/publishable without silently changing their tags. To apply the new tag policy, revise or rerun those products.

Tag-only changes are written even when canonical SEO content is unchanged. Tags remain outside the existing canonical SEO history/rollback field set; tag-only writes retain the SEO version, while their complete assessment/write is stored in the durable publish operation. No database migration or new environment setting is required.
