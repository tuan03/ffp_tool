import assert from "node:assert/strict";
import test from "node:test";

import { buildDefaultProfilesForStore, compileProfileVariants, storeProductProfileInputSchema } from "../product-profiles";
import { profileCollections, resolvePreaureumChoice, profileAdjustments } from "../product-profiles/selling-policy";
import { etsyCrawlEvidenceBlockers } from "../../scripts/pipeline-etsy-evidence";
import { applyPipelineProfile, readPipelinePolicy } from "../../scripts/pipeline-product-profile";
import { fromCustomizationNormalizerProduct, prepareShopifySyncProduct } from "../../src/modules/shopify-sync";
import { buildGoogleShoppingMetafields } from "../seo-worker/google-shopping-metafields";
import { applyProfileTemplate } from "../product-profiles/seo-input";

const source = buildDefaultProfilesForStore("preaureum").find(p => p.shopifyProductType === "Bible Cover");

test("the Preaureum cover is a 2 x 4 x 2 fixed USD matrix with unique SKUs and a size guide", () => {
  const profile = storeProductProfileInputSchema.parse(source);
  const compiled = compileProfileVariants({ ...profile, version: 1, createdAt: 0, updatedAt: 0, storeId: "preaureum" }, "amazon:B0FXGTZHC7");
  assert.equal(compiled.length, 16);
  assert.equal(new Set(compiled.map(v => v.sku)).size, 16);
  assert.equal(new Set(compiled.map(v => JSON.stringify(v.options))).size, 16);
  assert.deepEqual(profile.optionOrder, ["Add Leather Strap?", "Size", "Would you like to add a matching Leather Notebook?"]);
  assert.deepEqual(compiled.map(v => v.price.amount), [
    38.94, 55.93, 43.93, 60.92, 47.93, 64.92, 50.93, 67.92,
    42.93, 59.92, 47.92, 64.91, 51.92, 68.91, 54.92, 71.91,
  ]);
  for (const v of compiled) {
    assert.equal(v.price.currency, "USD");
    assert.equal(v.compareAtPrice, undefined);
    assert.deepEqual(Object.keys(v.options), profile.optionOrder);
  }
  const body = applyProfileTemplate("<p>Cross motif</p>", profile.descriptionTemplate);
  for (const dim of ["9.2", "10.2", "11.2", "2.48", "5.8"]) assert.ok(body.includes(dim));
  assert.doesNotMatch(body, /wallet|handbag/i);
  assert.deepEqual(profileAdjustments(profile.salesPolicy, 12, 25), {priceAddition: 0, discountPercent: 0});
  assert.deepEqual(profileAdjustments(undefined, 12, 25), {priceAddition: 12, discountPercent: 25});
});

test("Bible Cover copy explains fit and optional extras without assuming a strap or personalization", () => {
  const template = storeProductProfileInputSchema.parse(source).descriptionTemplate;
  const bullets = "<ul><li>Sunday study</li><li>Prayer &amp; reflection</li><li>Father's Day</li></ul>";
  const body = applyProfileTemplate("<p>Lion motif</p>" + bullets, template);
  assert.deepEqual([...body.matchAll(/<h3>(.*?)<\/h3>/g)].map(match => match[1]), [
    "Product Specifications", "Key Features", "Bible Cover Size Guide", "How to Choose the Right Size",
    "What's Included &amp; Optional Accessories", "Perfect For", "Care Instructions",
  ]);
  assert.match(body, /Vegan PU Leather/);
  assert.match(body, /UV Printing/);
  assert.match(body, /Zipper/);
  assert.match(body, /<th>Height<\/th><th>Width<\/th><th>Spine<\/th>/);
  for (const variant of source?.variants ?? []) {
    const [size, dims] = variant.options.Size.replace(" (inch)", "").split(" – ");
    const row = body.split('scope="row">' + size + "</th>")[1]?.split("</tr>")[0];
    assert.ok(row);
    for (const dim of dims.split(" × ")) assert.ok(row.includes(dim + "″"));
  }
  assert.match(body, /23\.4 cm/);
  assert.match(body, /6\.3 cm/);
  assert.match(body, /closed/i);
  assert.match(body, /optional leather strap/i);
  assert.match(body, /5\.5 × 5\.8 inches/);
  assert.match(body, /Bible is not included/);
  assert.doesNotMatch(body, /waterproof|water.resistant|built.in handle|1 inch of extra|0\.3 inch|personaliz|<!--/i);
  assert.ok(body.includes("<h3>Perfect For</h3>" + bullets));
  assert.equal(applyProfileTemplate(body, template), body);
  const plain = applyProfileTemplate("<p>Cover</p>", template);
  assert.doesNotMatch(plain, /Perfect For|<!--/);
  assert.match(plain, /Care Instructions/);
  assert.match(template.aiCopyRules.join(" "), /3 to 5.*Perfect For/);
  assert.match(template.aiCopyRules.join(" "), /personalization.*form/i);
});

test("wallet evidence only refines the handbag family, never changes a cover", () => {
  const seen = { evidence: [{ imageId: "main", matchingWallet: "visible", observation: "separate long wallet" }] };
  for (const source of ["amazon", "etsy"]) {
    const resolve = (key: string, viewed = ["main"]) => resolvePreaureumChoice(key, source, {}, seen, viewed);
    assert.equal(resolve("preaureum_bible_cover_v1"), "preaureum_bible_cover_v1");
    assert.equal(resolve("preaureum_handbag_v1"), "preaureum_handbag_wallet_v1");
    assert.equal(resolve("preaureum_handbag_wallet_v1", []), "preaureum_handbag_v1");
  }
});

test("cover collection is required exactly once, other valid themes can remain", () => {
  const collections = ["Bible Covers", "Christian Designs", "Leather Handbags", "Notebook", "NIV Engraved Bibles"]
    .map(title => ({title, id: title, description: "", handle: title.toLowerCase().replaceAll(" ", "-")}));
  const policy = storeProductProfileInputSchema.parse(source).salesPolicy;
  const filtered = profileCollections(collections, policy);
  assert.deepEqual(filtered.map(c => c.id), ["Bible Covers", "Christian Designs"]);
  assert.throws(() => profileCollections(collections.slice(1), policy), /PROFILE_COLLECTION_REQUIRED/);
  assert.equal(profileCollections(collections, undefined).length, collections.length);
});

test("Book Covers must not inherit default Google Shopping handbag fields", () => {
  const fields = buildGoogleShoppingMetafields({storeId:"preaureum",storeProfileId:"preaureum-handbags",
    categoryId:"gid://shopify/TaxonomyCategory/os-1-1",title:"Floral Bible Cover"});
  assert.deepEqual(fields.variantMetafields, []);
  assert.deepEqual(fields.productMetafields.map(field => [field.key, field.value]), [["google_product_category", "6176"]]);
});

test("pending Amazon and Etsy cover profiles keep 16 ordered options through Shopify preflight", () => {
  const profile = { ...storeProductProfileInputSchema.parse(source), storeId: "preaureum", version: 1, createdAt: 0, updatedAt: 0 };
  const listing = {
    sourcePlatform: "etsy", sourceKey: "etsy:123456789", sourceProductId: "123456789", etsyCatalogOnly: true,
    productProfileResolution: "pending_ai", etsyPriceProfile: "preaurem", sourceVariants: [{ id: "1" }],
    variantMatrix: { complete: true, catalogListingVerified: true }, etsyMetadata: { priceVerified: false },
  };
  assert.deepEqual(etsyCrawlEvidenceBlockers(listing, "preaurem"), []);
  assert.ok(etsyCrawlEvidenceBlockers({ ...listing, productProfileResolution: "invalid" }, "preaurem").length);
  for (const product of [listing, {
    sourcePlatform: "amazon", sourceKey: "amazon:B0FXGTZHC7:color:blue", parentAsin: "B0FXGTZHC7", asin: "B0FXGTZHC7",
    productProfileResolution: "pending_ai",
  }]) {
    const variants = compileProfileVariants(profile, product.sourceKey).map(v => ({
      ...v, options: Object.fromEntries(Object.entries(v.options).reverse()),
    }));
    const resolved = applyPipelineProfile(product, { ...profile, variants });
    assert.deepEqual(readPipelinePolicy(resolved), profile.salesPolicy);
    assert.equal((resolved.variantMatrix as { expectedCount: number }).expectedCount, 16);
    assert.throws(() => readPipelinePolicy({ ...resolved, variants: variants.slice(1) }), /PRODUCT_PROFILE_INVALID/);
    const payload = prepareShopifySyncProduct(fromCustomizationNormalizerProduct(resolved));
    assert.equal(payload.variants?.length, 16);
    assert.equal(new Set(payload.variants?.map(v => v.sku)).size, 16);
    assert.deepEqual(payload.variants?.[0]?.optionValues?.map(o => o.optionName), profile.optionOrder);
    assert.equal(payload.variants?.[15]?.price, "71.91");
  }
});
