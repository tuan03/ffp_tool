import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { PGlite } from "@electric-sql/pglite";

import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";
import { resolveStoreProfile } from "../../src/modules/seo-content";
import { getQueueSchemaSql } from "../custom-gpt-seo/postgres-database";
import { buildDefaultProfilesForStore, productProfilePresetKey, ProductProfileRepository, storeProductProfileInputSchema } from "../product-profiles";
import { resolveMatSurface } from "../product-profiles/mat-surface";
import { COIR_MAT, REGULAR_MAT, rugMetafields, withRugSizes } from "../product-profiles/rug-specifications";
import { applyProfileTemplate } from "../product-profiles/seo-input";
import { workerAnalysisSchema } from "../seo-worker/mcp-server";
import { compileStageInstructions } from "../seo-worker/prompt-compiler";
import { SeoWorkerRepository } from "../seo-worker/repository";
import { createWorkerWorkflowEngine } from "../seo-worker/workflow-engine";

function createPgliteDb(pg: PGlite) {
  return {
    transaction: <T>(operation: (sql: { query: (text: string, values?: readonly unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }) => Promise<T>) =>
      pg.transaction(tx =>
        operation({
          query: async (sql, values) => ({
            rows: (await tx.query<Record<string, unknown>>(sql, values ? [...values] : undefined)).rows,
          }),
        }),
      ),
  };
}

test("Chillgen upgrades empty templates once without replacing custom settings", async () => {
  const pg = await PGlite.create();
  try {
    await pg.exec(getQueueSchemaSql("public"));
    const repo = new ProductProfileRepository(createPgliteDb(pg));
    const store = "chillgen-real";
    const [rect, round] = buildDefaultProfilesForStore(store);
    const legacy = await repo.upsertProfile(store, { ...rect, isActive: false,
      variants: rect.variants.slice(1), descriptionTemplate: { prefixHtml: "intro", suffixHtml: "", aiCopyRules: ["custom"] } });
    const custom = await repo.upsertProfile(store, { ...round, descriptionTemplate: { ...round.descriptionTemplate, suffixHtml: "Custom" } });
    const profiles = await repo.ensureStoreDefaultsSeeded(store);
    const upgraded = profiles.find(p => p.profileKey === rect.profileKey);
    assert.equal(upgraded?.version, legacy.version + 1);
    assert.equal(upgraded.isActive, false);
    assert.deepEqual(upgraded.variants, legacy.variants);
    assert.equal(upgraded.descriptionTemplate.prefixHtml, "intro");
    assert.deepEqual(profiles.find(p => p.profileKey === round.profileKey), custom);
    assert.ok(profiles.some(p => p.profileKey === COIR_MAT));
    assert.deepEqual(await repo.ensureStoreDefaultsSeeded(store), profiles);
  } finally {
    await pg.close();
  }
});

test("Chillgen derives a single price-free guide from selected sizes", () => {
  const guides = buildDefaultProfilesForStore("capozen").map(withRugSizes);
  const examples = ["61 × 91.4 cm", "Ø 61 cm", "45.7 × 45.7 cm", "20\"x31\" (50.8 × 78.7 cm) + 20", "61 × 182.9 cm", "61 × 40.6 cm", "61 × 40.6 cm"];
  for (const [i, template] of guides.entries()) {
    const html = applyProfileTemplate("<p>Intro</p>", template);
    assert.ok(html.includes(examples[i]), examples[i]);
    assert.equal(applyProfileTemplate(html, template), html);
    assert.equal(html.split("Size Guide").length, 2);
    assert.doesNotMatch(html, /USD|\$/);
    assert.equal(applyProfileTemplate("<h3>Technical Specifications</h3>", template), "<h3>Technical Specifications</h3>");
  }
  assert.deepEqual(rugMetafields(COIR_MAT).map(field => field.value).slice(0, 3), ["DES-05", "Doormat", "Faux Coir"]);
  assert.equal(rugMetafields(COIR_MAT).some(f => f.key === "amazon_backing_material"), false);
});

test("MCP accepts Coir gallery notes without weakening the evidence contract", () => {
  const schema = workerAnalysisSchema.shape.evidence;
  const expected = { imageId: "image-1", observation: "Fibrous texture", matSurface: "coir", overlays: { tiled: false, regions: [] } };
  const { observation, ...rest } = expected;
  for (const count of [5, 9]) {
    const images = Array.from({ length: count }, (_, i) => ({ ...rest, imageId: "image-" + (i + 1),
      ...(count === 5 ? { observations: observation } : { observation }), matSurfaceEvidence: observation }));
    assert.deepEqual(schema.parse(images), images.map(({ imageId }) => ({ ...expected, imageId })));
  }
  assert.deepEqual(schema.parse([{ ...expected, matSurfaceReason: "Coarse look", visibleDetails: "Pile", summary: "Mat", description: "Mat" }]), [expected]);
  for (const invalid of [{ ...rest, matSurfaceEvidence: "coir" }, { ...rest, observations: " " },
    { ...expected, matSurface: "natural" }, { ...expected, imageId: "" }, { ...expected, overlay: {} },
    { ...expected, overlays: { tiled: "no" } }]) assert.equal(schema.safeParse([invalid]).success, false);
  const prompt = compileStageInstructions({ stage: "OBSERVE_AND_ANALYZE", source: "amazon", remainingImagesCount: 0,
    hasCustomizerAudit: false, hasWalletPolicy: false, hasDoormatProfiles: true });
  assert.match(prompt, /"observation":.*"matSurface":/);
});

test("mat evidence only refines automatic doormats and conflicts require review", () => {
  const evidence = { evidence: [{ imageId: "a", matSurface: "coir", observation: "Fibrous surface" }] };
  assert.equal(workerAnalysisSchema.shape.evidence.parse(evidence.evidence)[0].matSurface, "coir");
  assert.equal(resolveMatSurface(REGULAR_MAT, "etsy", {}, evidence, ["a"]), COIR_MAT);
  assert.equal(resolveMatSurface(REGULAR_MAT, "etsy", { chillgenMatChoice: COIR_MAT }, {}, []), COIR_MAT);
  assert.equal(resolveMatSurface(REGULAR_MAT, "etsy", {}, evidence, ["other"]), REGULAR_MAT);
  assert.equal(resolveMatSurface(REGULAR_MAT, "amazon", { sourceTitle: "Faux Coir Door Mat" }, {}, []), COIR_MAT);
  assert.equal(resolveMatSurface(REGULAR_MAT, "amazon", { productDetails: { Material: "Cotton" } }, evidence, ["a"]), undefined);
  assert.equal(resolveMatSurface(REGULAR_MAT, "amazon", { preset: REGULAR_MAT, chillgenPresetLocked: true }, evidence, ["a"]), REGULAR_MAT);
  assert.equal(resolveMatSurface(REGULAR_MAT, "manual", {}, evidence, ["a"]), REGULAR_MAT);
  assert.equal(resolveMatSurface("chillgen_rect_rug_v1", "amazon", {}, evidence, ["a"]), "chillgen_rect_rug_v1");
});

test("only the untouched Preaureum Bible Cover template upgrades once, keeping all sales settings", async () => {
  const legacy = {
    prefixHtml: "",
    suffixHtml: "<h3>Bible Cover Size Guide</h3><table><thead><tr><th>Size</th><th>Dimensions (inches)</th></tr></thead><tbody>"
      + "<tr><th scope=\"row\">M</th><td>9.2 × 6.3 × 1.7</td></tr>"
      + "<tr><th scope=\"row\">L</th><td>10.2 × 7 × 1.9</td></tr>"
      + "<tr><th scope=\"row\">XL</th><td>11.2 × 8 × 2.4</td></tr>"
      + "<tr><th scope=\"row\">2XL</th><td>12 × 9.1 × 2.48</td></tr>"
      + "</tbody></table><p>Measure your Bible before choosing a size.</p>"
      + "<h3>Optional Accessories</h3><p>The base price covers the Bible cover alone. A leather strap and a matching leather notebook (5.5 × 5.8 inches) are available separately. Choose either, both or neither.</p>",
    aiCopyRules: [
      "Use Bible Cover in both titles. Describe the cover and the observed artwork. Do not claim the Bible itself is included or infer the cover material.",
      "Omit accessories from titles. The strap and notebook are optional paid extras. Never present them as included. The server appends sizes and accessories.",
      "Use only matching visual theme collections in addition to Bible Covers. Never assign a handbag, notebook or Bible book collection.",
    ],
  };
  const pg = await PGlite.create();
  try {
    await pg.exec(getQueueSchemaSql("public"));
    const repo = new ProductProfileRepository(createPgliteDb(pg));
    const store = "preaureum-real";
    const cover = buildDefaultProfilesForStore(store).find(p => p.shopifyProductType === "Bible Cover");
    assert.ok(cover);
    const original = await repo.upsertProfile(store, { ...cover, isActive: false, descriptionTemplate: legacy });
    const saved = (await repo.ensureStoreDefaultsSeeded(store)).find(p => p.profileKey === cover.profileKey);
    assert.equal(saved?.version, original.version + 1);
    assert.equal(saved.isActive, false);
    assert.deepEqual(saved.descriptionTemplate, cover.descriptionTemplate);
    assert.deepEqual(saved.variants, original.variants);
    assert.deepEqual(saved.salesPolicy, original.salesPolicy);
    assert.deepEqual((await repo.ensureStoreDefaultsSeeded(store)).find(p => p.profileKey === cover.profileKey), saved);
    const edited = await repo.upsertProfile("preaureum", { ...cover, descriptionTemplate: { ...legacy, prefixHtml: "<p>My store</p>" } });
    assert.deepEqual((await repo.ensureStoreDefaultsSeeded("preaureum")).find(p => p.profileKey === cover.profileKey), edited);
  } finally {
    await pg.close();
  }
});

test("Preaureum upgrades original Notebook descriptions once and preserves operator edits", async () => {
  const pg = await PGlite.create();
  try {
    await pg.exec(getQueueSchemaSql("public"));
    const repo = new ProductProfileRepository(createPgliteDb(pg));
    const store = "preaureum_real";
    const profiles = buildDefaultProfilesForStore(store).filter(p => p.shopifyProductType === "Notebook");
    assert.equal(profiles.length, 2);
    for (const profile of profiles) {
      const set = profile.profileKey === "preaureum_notebook_set_v1";
      const legacy = {
        prefixHtml: "",
        suffixHtml: "<p>Choose one-sided or double-sided printing.</p>"
          + (set ? "<p>The base price is for the notebook alone. Select Notebook + Pen Set to add the pen and box for an extra charge.</p>" : ""),
        aiCopyRules: [
          "Use Notebook in both titles. Focus on the design. Omit accessories from titles. Do not infer paper, materials, dimensions or page counts.",
          "The server appends print options. Do not duplicate them. Choose only relevant theme collections alongside Notebook.",
          set ? "The pen and box are available only in the paid set. Never imply they are included with the notebook. The server appends the set explanation."
            : "Sell only the notebook. Do not offer or promise a pen, gift box or set.",
        ],
      };
      await repo.upsertProfile(store, { ...profile, isActive: !set, descriptionTemplate: legacy });
      const prior = {
        prefixHtml: "",
        suffixHtml: "<h3>Product Specifications</h3><table><thead><tr><th>Feature</th><th>Details</th></tr></thead><tbody>"
          + '<tr><th scope="row">Sheet Size</th><td>5.8″ × 8.5″ (14.7 × 21.6 cm)</td></tr>'
          + '<tr><th scope="row">Size Reference</th><td>Approximately A5</td></tr>'
          + '<tr><th scope="row">Page Count</th><td>200 pages</td></tr>'
          + '<tr><th scope="row">Paper Type</th><td>Lined paper</td></tr>'
          + '<tr><th scope="row">Cover Material</th><td>PU leather</td></tr>'
          + '<tr><th scope="row">Print Options</th><td>One-sided or double-sided printing</td></tr></tbody></table>'
          + (set ? "<h3>Set Options</h3><p>The base price includes the notebook only. Choose Notebook + Pen Set to add a pen and gift box for an extra charge.</p>" : ""),
        aiCopyRules: [legacy.aiCopyRules[0],
          "The server appends a Product Specifications table. Do not repeat the table, dimensions, page count, paper type, cover material or print options in the description. Choose only relevant theme collections alongside Notebook.",
          legacy.aiCopyRules[2]],
      };
      await repo.upsertProfile("preaureum-real", { ...profile, descriptionTemplate: prior });
      await repo.upsertProfile("preaureum-test", { ...profile, descriptionTemplate: { ...prior, aiCopyRules: ["My copy rules"] } });
      const custom = { ...legacy, suffixHtml: "<p>My own specifications</p>" };
      await repo.upsertProfile("preaureum", { ...profile, descriptionTemplate: custom });
    }
    const upgraded = await repo.ensureStoreDefaultsSeeded(store);
    assert.deepEqual(await repo.ensureStoreDefaultsSeeded(store), upgraded);
    const custom = await repo.ensureStoreDefaultsSeeded("preaureum");
    const prior = await repo.ensureStoreDefaultsSeeded("preaureum-real");
    const edited = await repo.ensureStoreDefaultsSeeded("preaureum-test");
    for (const profile of profiles) {
      const saved = upgraded.find(p => p.profileKey === profile.profileKey);
      assert.equal(saved?.version, 2);
      assert.equal(saved.isActive, profile.profileKey !== "preaureum_notebook_set_v1");
      assert.deepEqual(saved.variants, profile.variants);
      assert.deepEqual(saved.descriptionTemplate, profile.descriptionTemplate);
      assert.match(saved.descriptionTemplate.suffixHtml, /Product Specifications/);
      assert.deepEqual(prior.find(p => p.profileKey === profile.profileKey)?.descriptionTemplate, profile.descriptionTemplate);
      assert.deepEqual(edited.find(p => p.profileKey === profile.profileKey)?.descriptionTemplate.aiCopyRules, ["My copy rules"]);
      assert.equal(custom.find(p => p.profileKey === profile.profileKey)?.descriptionTemplate.suffixHtml, "<p>My own specifications</p>");
    }
  } finally {
    await pg.close();
  }
});

test("starter profiles preserve store pricing and Etsy wallet evidence is scoped to viewed images", () => {
  const bags = buildDefaultProfilesForStore("preaureum_real").map(profile => storeProductProfileInputSchema.parse(profile));
  assert.deepEqual(bags.map(p => p.variants.length), [3, 6, 16, 2, 4, 2]);
  assert.deepEqual(bags[0]?.variants.map(v => v.price), [48.90, 68.90, 99.90]);
  assert.deepEqual(bags[1]?.variants.map(v => v.price), [48.90, 74.90, 68.90, 94.90, 99.90, 125.90]);
  const rugs = buildDefaultProfilesForStore("chillgen-real").map(profile => storeProductProfileInputSchema.parse(profile));
  assert.deepEqual(rugs.map(p => p.variants.length), [4, 5, 6, 6, 3, 3, 3]);
  assert.deepEqual(rugs[6]?.variants.map(v => v.price), [35.9, 50.9, 65.9]);
  for (const rug of rugs) assert.match(rug.descriptionTemplate.suffixHtml, /amazon-product-specifications/);
  assert.match(rugs[6]?.descriptionTemplate.suffixHtml ?? "", /Faux Coir/);
  assert.doesNotMatch(rugs[6]?.descriptionTemplate.suffixHtml ?? "", /Rubber|Polyester|Flat Woven/);
  assert.deepEqual(rugs[5]?.variants.map(v => v.price), [25.9, 29.9, 34.9]);
  assert.deepEqual(buildDefaultProfilesForStore("capozen"), rugs);
  assert.deepEqual(buildDefaultProfilesForStore("capozen-other"), []);
  const snapshot = { preset: "preaureum_handbag_v1", etsyCatalogOnly: true, etsyPriceProfile: "preaurem",
    etsyWalletCatalog: { preset: "preaureum_handbag_wallet_v1" } };
  const entry = { imageId: "gallery", observation: "Separate matching wallet", matchingWallet: "visible" };
  assert.equal(workerAnalysisSchema.shape.evidence.safeParse([entry]).success, true);
  assert.equal(workerAnalysisSchema.shape.evidence.safeParse([{ imageId: "front", observation: "Boxed notebook and pen", notebookSet: "visible" }]).success, true);
  assert.equal(workerAnalysisSchema.shape.evidence.safeParse([{ imageId: "front", observation: "Unknown", notebookSet: "maybe" }]).success, false);
  const analysis = { evidence: [entry] };
  assert.equal(productProfilePresetKey("etsy", snapshot, analysis, ["main"]), snapshot.preset);
  assert.equal(productProfilePresetKey("etsy", snapshot, analysis, ["main", "gallery"]), snapshot.etsyWalletCatalog.preset);
  assert.equal(productProfilePresetKey("amazon", snapshot, analysis, ["main", "gallery"]), snapshot.preset);
  assert.equal(productProfilePresetKey("amazon", { preset: "chillgen_doormat_v1" }), "chillgen_doormat_v1");
  assert.equal(productProfilePresetKey("amazon", { preset: "chillgen_new_design" }), undefined);
  assert.equal(productProfilePresetKey("etsy", { preset: "preaureum_handbag_custom" }), undefined);
  assert.equal(productProfilePresetKey("amazon", { preset: "jeminise_blanket_v2" }), undefined);
  assert.match(compileStageInstructions({ stage: "OBSERVE_AND_ANALYZE", source: "etsy", remainingImagesCount: 0,
    hasCustomizerAudit: false, hasWalletPolicy: true, hasEtsySource: true }), /matchingWallet/);
});

test("Store Product Profiles: per-store isolation, Jeminise 12-profile seed parity, AI visual match, and new product type report", async () => {
  const pg = await PGlite.create();
  try {
    await pg.exec(getQueueSchemaSql("public"));
    const db = createPgliteDb(pg);
    const profilesRepo = new ProductProfileRepository(db);
    const workerRepo = new SeoWorkerRepository(db);
    const [original] = buildDefaultProfilesForStore("preaureum");
    assert.ok(original);
    const savedBag = await profilesRepo.upsertProfile("preaureum", { ...original, displayName: "My bag" });
    const existing = await profilesRepo.ensureStoreDefaultsSeeded("preaureum");
    assert.equal(existing.length, 5);
    assert.deepEqual(existing.find(item => item.profileKey === original.profileKey), savedBag);
    const cover = existing.find(item => item.shopifyProductType === "Bible Cover");
    assert.equal(cover?.salesPolicy?.requiredCollectionHandle, "bible-covers");
    assert.ok(cover);
    await profilesRepo.upsertProfile("preaureum", { ...buildDefaultProfilesForStore("preaureum")[2], isActive: false });
    assert.equal((await profilesRepo.ensureStoreDefaultsSeeded("preaureum")).find(p => p.profileKey === cover.profileKey)?.isActive, false);
    await profilesRepo.deleteProfile("preaureum", cover.profileKey);
    assert.equal((await profilesRepo.ensureStoreDefaultsSeeded("preaureum")).length, 4);
    const notebooks = existing.filter(p => p.shopifyProductType === "Notebook");
    assert.equal(notebooks.length, 2);
    await profilesRepo.deleteProfile("preaureum", notebooks[0].profileKey);
    assert.equal((await profilesRepo.ensureStoreDefaultsSeeded("preaureum")).length, 3);
    const niv = existing.find(p => p.shopifyProductType === "NIV Engraved Bible");
    assert.ok(niv);
    await profilesRepo.deleteProfile("preaureum", niv.profileKey);
    assert.equal((await profilesRepo.ensureStoreDefaultsSeeded("preaureum")).length, 2);
    assert.equal((await profilesRepo.ensureStoreDefaultsSeeded("preaureum_real")).length, 6);

    // 1. Jeminise starter seed parity (12 profiles: Quilt 15v, Duvet 12v, Comforter 20v, Throw 8v, Woven 8v, Coloring 4v, Hooded 6v, Grave 0v, Sofa Cover 9v, Shaped Pillow 6v, Pocket Pillow 3v, Pillow Cover 3v)
    const jeminiseProfiles = await profilesRepo.ensureStoreDefaultsSeeded("jeminise");
    assert.equal(jeminiseProfiles.length, 12);
    const byKey = new Map(jeminiseProfiles.map(p => [p.profileKey, p]));
    assert.equal(byKey.get("quilt-set")?.variants.length, 15);
    assert.equal(byKey.get("duvet-cover-set")?.variants.length, 12);
    assert.equal(byKey.get("comforter-set")?.variants.length, 20);
    assert.equal(byKey.get("throw-blanket")?.variants.length, 8);
    assert.equal(byKey.get("woven-blanket")?.variants.length, 8);
    assert.equal(byKey.get("woven-blanket")?.shopifyProductType, "Woven Blanket");
    assert.equal(byKey.get("coloring-blanket")?.variants.length, 4);
    assert.equal(byKey.get("hooded-blanket")?.variants.length, 6);
    assert.equal(byKey.get("grave-blanket")?.variants.length, 0);
    assert.equal(byKey.get("sofa-cover")?.variants.length, 9);
    assert.equal(byKey.get("sofa-cover")?.shopifyProductType, "Sofa Cover");
    assert.match(byKey.get("sofa-cover")?.descriptionTemplate.suffixHtml ?? "", /Sofa Cover Series/);
    assert.equal(byKey.get("pillow"), undefined);
    assert.equal(byKey.get("shaped-pillow")?.variants.length, 6);
    assert.equal(byKey.get("pocket-pillow")?.variants.length, 3);
    assert.equal(byKey.get("pillow-cover")?.variants.length, 3);
    assert.match(byKey.get("pillow-cover")?.descriptionTemplate.suffixHtml ?? "", /Cover only/);
    assert.match(byKey.get("coloring-blanket")?.descriptionTemplate.prefixHtml ?? "", /DIY Coloring Blanket/);
    assert.match(byKey.get("quilt-set")?.descriptionTemplate.suffixHtml ?? "", /Quilt Set/);

    // 2. Store B is completely independent even when selling a product with the same profileKey ("throw-blanket")
    await profilesRepo.upsertProfile("store-b", {
      profileKey: "throw-blanket",
      displayName: "Store B Luxury Throw",
      shopifyProductType: "Luxury Blanket",
      visualRecognitionGuide: "Heavy knit throw blanket.",
      breadcrumbHints: ["Throws"],
      optionOrder: ["Size"],
      variants: [
        { code: "ONE", options: { Size: "One Size (60x80)" }, price: 99.0, currency: "USD" },
      ],
      descriptionTemplate: {
        prefixHtml: "<p>Store B exclusive knit.</p>",
        suffixHtml: "<p>Dry clean only.</p>",
        aiCopyRules: ["Mention Store B knit aesthetic."],
      },
      isActive: true,
    });
    const storeBProfiles = await profilesRepo.listProfiles("store-b");
    assert.equal(storeBProfiles.length, 1);
    assert.equal(storeBProfiles[0]?.variants[0]?.price, 99);
    const jeminiseAfter = await profilesRepo.listProfiles("jeminise");
    assert.equal(jeminiseAfter.find(p => p.profileKey === "throw-blanket")?.variants.length, 8);

    // 3. Direct MCP v2 AI visual classification:
    //    Job 1: Blanket with keyword-stuffed title ("Books Bedding") + leaf breadcrumb "Throws" -> AI matches "blanket"
    //    Job 2: Ceramic Coffee Mug not in Jeminise profiles -> AI reports NEW_PRODUCT_PROFILE_REQUIRED
    const storeProfile = resolveStoreProfile({ storeId: "jeminise", siteDomain: "jeminise.com" });
    assert.ok(storeProfile);

    const makeJob = (id: string, sourceIdentity: string, categories: string[]): GptSeoJob => ({
      id,
      storeId: "jeminise",
      source: "amazon",
      sourceIdentity,
      status: "PENDING",
      inputHash: `hash-${id}`,
      createdAt: id === "job-blanket" ? 1000 : 2000,
      updatedAt: id === "job-blanket" ? 1000 : 2000,
      settings: { provider: "codex_mcp", batchSize: 1, version: 1, language: "en-US", instructions: "" },
      checkpoints: {},
      input: {
        niche: "Bedding",
        storeProfile: {
          ...storeProfile,
          contentRules: ["Retired rule from a persisted crawl"],
          productDescriptionPolicy: { mode: "visual-design-only", excludedTopics: ["formats"] },
        },
        images: [{ id: "img-1", url: "https://cdn.shopify.com/img-1.jpg" }],
      },
      original: {
        categories,
        leafCategory: categories[categories.length - 1],
        crawlerClassificationMode: "automatic",
      },
      execution: {
        storeId: "jeminise",
        source: "amazon",
        sourceIdentity,
        providerId: "codex_mcp",
        pipelineVersion: "seo-worker-v2",
        originalSnapshot: {
          categories,
          leafCategory: categories[categories.length - 1],
          productProfileResolution: "pending_ai",
          crawlerConfiguredProductType: "Bedding",
          crawlerUseProductProfiles: false,
          crawlerClassificationMode: "automatic",
          variants: [],
        },
      },
    });

    const jobBlanket = makeJob("job-blanket", "amazon:B0BB96K6H8:color:book", [
      "Home & Kitchen",
      "Bedding",
      "Kids' Bedding",
      "Blankets & Throws",
      "Throws",
    ]);
    const jobMug = makeJob("job-mug", "amazon:B0MUG00001:color:white", [
      "Home & Kitchen",
      "Kitchen & Dining",
      "Dining & Entertaining",
      "Glassware & Drinkware",
      "Coffee Mugs",
    ]);

    for (const j of [jobBlanket, jobMug]) {
      await pg.query(
        "INSERT INTO gpt_jobs(id,store_id,dedup,status,payload,created_at,provider) VALUES ($1,$2,$3,'PENDING',$4,$5,'codex_mcp')",
        [j.id, j.storeId, `dedup-${j.id}`, JSON.stringify(j), j.createdAt],
      );
    }

    await workerRepo.enableStore("jeminise");
    const issued = await workerRepo.issueToken({ storeId: "jeminise", workerId: "w-1", createdBy: "op" });

    const leafCat = {
      id: "gid://shopify/TaxonomyCategory/hg-blankets",
      name: "Blankets",
      fullName: "Home & Garden > Linens & Bedding > Bedding > Blankets",
      isLeaf: true,
    };
    const bookCoverCategory = { ...leafCat, id: "gid://shopify/TaxonomyCategory/os-1-1", name: "Book Covers", fullName: "Book Covers" };
    const engine = createWorkerWorkflowEngine(workerRepo, {
      categoryMetafields: async (storeId, categoryId) => ({
        version: 1, storeId, categoryId, sourceHash: "f".repeat(64),
        fields: categoryId.endsWith("/me-1-3") ? [{
          id: "shopify.book-cover-type", name: "Book cover type", namespace: "shopify", key: "book-cover-type",
          active: true, type: "list.metaobject_reference", currentValue: null, validations: [],
          choices: [{ value: "gid://shopify/Metaobject/99", label: "Soft" }],
        }] : [],
      }),
      checkSource: async () => undefined,
      downloadImage: async () => ({ bytes: Buffer.from("fake-png"), contentType: "image/png", extension: "png" }),
      research: async seeds => Object.fromEntries(seeds.map(s => [s, [s]])),
      checkKeywords: async kws => ({
        revision: 1,
        previousKeywords: [],
        conflicts: kws.map(k => ({ keyword: k, matches: [] })),
        semanticMode: "local_with_gpt_review" as const,
      }),
      taxonomyCategorySearch: async () => [leafCat],
      taxonomyCategoryResolve: async (store, id) => id === "gid://shopify/TaxonomyCategory/os-4-9-9-3"
        ? { ...leafCat, id, name: "Journals", fullName: "Notebooks & Notepads > Journals" }
        : id === "gid://shopify/TaxonomyCategory/me-1-3"
          ? { ...leafCat, id, name: "Print Books", fullName: "Media > Books > Print Books" }
          : store === "preaureum" ? bookCoverCategory : leafCat,
      classificationCatalog: async store => store === "preaureum" ? ({
        collections: ["Bible Covers", "Handbags", "Christian Designs", "Notebook", "NIV Engraved Bibles"].map(title => ({
          id: title, title, handle: title === "Notebook" ? "notebooks" : title.toLowerCase().replaceAll(" ", "-"), description: "",
        })),
        productTypes: ["Leather Handbag"],
      }) : ({
        storeId: "jeminise",
        collections: [],
        productTypes: ["Bedding", "Blanket"],
      }),
      loadProductProfiles: sId => profilesRepo.ensureStoreDefaultsSeeded(sId),
    });

    // Claim Job 1 -> receives lightweight productProfileCatalog + leafBreadcrumb "Throws" (NOT 47 variants!)
    const claim1 = await engine.claimWorkspace(issued.token, randomUUID(), { storeId: "jeminise", targetCount: 2 });
    assert.doesNotMatch(claim1.envelope.nextAction?.instructions ?? "", /notebookSet/);
    assert.equal(claim1.envelope.stage, "OBSERVE_AND_ANALYZE");
    const ws1 = claim1.envelope.workspace as {
      productProfileCatalog?: readonly { profileKey: string; variants?: unknown }[];
      sourceBreadcrumb?: { leafBreadcrumb: string; fullBreadcrumb: string };
    };
    assert.equal(ws1.productProfileCatalog?.length, 12);
    assert.equal("fixedProductType" in ws1, false);
    assert.doesNotMatch(JSON.stringify(ws1), /Retired rule|visual-design-only/);
    assert.equal(ws1.productProfileCatalog?.[0]?.variants, undefined, "Never send full variant matrices to AI context");
    assert.equal(ws1.sourceBreadcrumb?.leafBreadcrumb, "Throws");

    // AI visually classifies Job 1 as "throw-blanket" -> Server compiles 8 variants + locks fixedProductType="Blanket"
    const analyze1 = await engine.analyzeAndResearch(issued.token, claim1.envelope.workToken ?? "", randomUUID(), {
      analysis: {
        physicalProductIdentity: "Throw Blanket",
        visualEntities: "book lover quote illustration on soft fleece throw blanket",
        sceneContext: "flat lay blanket",
        identityCandidates: ["throw blanket", "fleece blanket"],
        excludedSceneEntities: [],
        confidence: 0.95,
        reviewRequired: false,
        typography: { visibleTexts: [], customizationSampleTexts: [], styleSummary: "printed text" },
        shoppingContext: {
          targetAudience: ["book lovers"],
          suitableOccasions: ["birthday"],
          useCases: ["reading throw"],
          buyerIntentKeywords: ["book lover throw blanket"],
        },
        evidence: [{ imageId: "img-1", observation: "Standalone folded throw blanket without pillow shams" }],
      },
      keywordSeeds: ["book lover blanket"],
      taxonomyQueries: ["blankets"],
      productProfileDecision: {
        status: "matched",
        profileKey: "throw-blanket",
        confidence: 0.96,
        imageIds: ["img-1"],
        visualReason: "Image shows a single standalone throw blanket without pillowcases; leaf breadcrumb 'Throws' confirms.",
        usedBreadcrumbFallback: false,
      },
    });
    assert.equal(analyze1.envelope.stage, "AUTHOR_AND_SUBMIT");
    const authoring1 = analyze1.envelope.authoringContext as {
      resolvedProductProfile?: {
        profileKey: string;
        shopifyProductType: string;
        variantCount: number;
        optionValues?: Readonly<Record<string, readonly string[]>>;
        specSummary?: string;
      };
      classificationContext?: { fixedProductType?: string };
    };
    assert.equal(authoring1.resolvedProductProfile?.profileKey, "throw-blanket");
    assert.equal(authoring1.resolvedProductProfile?.variantCount, 8);
    assert.match(analyze1.envelope.nextAction?.instructions ?? "", /only source of product specifications/i);
    assert.deepEqual(authoring1.resolvedProductProfile?.optionValues?.Material, ["Fleece", "Sherpa"]);
    assert.match(authoring1.resolvedProductProfile?.specSummary ?? "", /Plush Sherpa/);
    assert.equal(authoring1.classificationContext?.fixedProductType, "Blanket");

    // Release Job 1 so we can claim Job 2 (Coffee Mug) and test NEW_PRODUCT_PROFILE_REQUIRED
    await workerRepo.release(issued.token, (await workerRepo.resolveWorkToken(issued.token, claim1.envelope.workToken ?? "")).lease, {
      code: "TEST_ADVANCE",
      retryable: false,
      requestId: randomUUID(),
    });

    const claim2 = await engine.claimWorkspace(issued.token, randomUUID(), { storeId: "jeminise", targetCount: 2 });
    assert.equal(claim2.envelope.jobId, "job-mug");
    const analyze2 = await engine.analyzeAndResearch(issued.token, claim2.envelope.workToken ?? "", randomUUID(), {
      analysis: {
        physicalProductIdentity: "Ceramic Coffee Mug",
        visualEntities: "white ceramic handle mug with floral print",
        sceneContext: "kitchen table",
        identityCandidates: ["coffee mug"],
        excludedSceneEntities: ["table"],
        confidence: 0.98,
        reviewRequired: false,
        typography: { visibleTexts: [], customizationSampleTexts: [], styleSummary: "no text" },
        shoppingContext: {
          targetAudience: ["coffee drinkers"],
          suitableOccasions: ["gift"],
          useCases: ["morning coffee"],
          buyerIntentKeywords: ["floral coffee mug"],
        },
        evidence: [{ imageId: "img-1", observation: "Ceramic coffee mug with handle" }],
      },
      keywordSeeds: ["floral coffee mug"],
      taxonomyQueries: ["mugs"],
      productProfileDecision: {
        status: "new_product_type",
        suggestedProductType: "Coffee Mug",
        visualReason: "Image depicts a ceramic coffee mug, which does not match Bedding or Blanket profiles.",
        observedBreadcrumb: "Home & Kitchen > Kitchen & Dining > Dining & Entertaining > Glassware & Drinkware > Coffee Mugs",
        imageIds: ["img-1"],
      },
    });
    assert.equal(analyze2.envelope.stage, "STOPPED");
    assert.equal(analyze2.envelope.status, "WAITING_INPUT");
    assert.equal(analyze2.envelope.stopReason, "NEW_PRODUCT_PROFILE_REQUIRED");
    const report = (analyze2.envelope.workspace as { newProductTypeReport?: { suggestedProductType: string } }).newProductTypeReport;
    assert.equal(report?.suggestedProductType, "Coffee Mug");

    const storeId = "preaureum";
    await profilesRepo.importProfiles(storeId, buildDefaultProfilesForStore(storeId));
    const bagProfile = resolveStoreProfile({ storeId });
    assert.ok(bagProfile);
    const rawJob = makeJob("job-cover", "amazon:B0FXGTZHC7:color:blue", ["Book Covers"]);
    assert.ok(rawJob.execution.originalSnapshot && typeof rawJob.execution.originalSnapshot === "object");
    const coverJob = {
      ...rawJob, storeId, execution: { ...rawJob.execution, storeId },
      original: { ...rawJob.execution.originalSnapshot, crawlerUseProductProfiles: true },
      input: { ...rawJob.input, storeProfile: bagProfile },
    };
    await pg.query(
      "INSERT INTO gpt_jobs(id,store_id,dedup,status,payload,created_at,provider) VALUES ($1,$2,$3,'PENDING',$4,$5,'codex_mcp')",
      [coverJob.id, storeId, "dedup-cover", JSON.stringify(coverJob), coverJob.createdAt],
    );
    await workerRepo.enableStore(storeId);
    const worker = await workerRepo.issueToken({ storeId, workerId: "w-cover", createdBy: "op" });
    const claim = await engine.claimWorkspace(worker.token, randomUUID(), { storeId, targetCount: 1 });
    assert.equal(claim.envelope.stage, "OBSERVE_AND_ANALYZE");
    const observed = await engine.analyzeAndResearch(worker.token, claim.envelope.workToken ?? "", randomUUID(), {
      analysis: {
        physicalProductIdentity: "Bible Cover", visualEntities: "cross on a zipped book case",
        sceneContext: "open case", identityCandidates: ["Bible Cover"], excludedSceneEntities: ["book"],
        confidence: 0.97, reviewRequired: false,
        typography: { visibleTexts: [], customizationSampleTexts: [], styleSummary: "plain lettering" },
        shoppingContext: { targetAudience: ["readers"], suitableOccasions: ["church"],
          useCases: ["carry a Bible"], buyerIntentKeywords: ["cross Bible cover"] },
        evidence: [{ imageId: "img-1", observation: "Fitted book case with a spine and perimeter zipper" }],
      },
      keywordSeeds: ["cross bible cover"], taxonomyQueries: ["handbag"],
      productProfileDecision: { status: "matched", profileKey: cover.profileKey, confidence: 0.97, imageIds: ["img-1"],
        visualReason: "A fitted book-shaped zip cover and inner sleeves are visible.", usedBreadcrumbFallback: false },
    });
    assert.equal(observed.envelope.stage, "AUTHOR_AND_SUBMIT");
    const authoring = observed.envelope.authoringContext as {
      resolvedProductProfile: { variantCount: number; requiredCollectionHandle: string };
      classificationContext: { fixedProductType: string; eligibleCollections: {title: string}[] };
      leafCategories: { id: string; attributeEvidence?: readonly { labels: readonly string[] }[] }[];
    };
    assert.equal(authoring.resolvedProductProfile.variantCount, 16);
    assert.equal(authoring.resolvedProductProfile.requiredCollectionHandle, "bible-covers");
    assert.match(JSON.stringify(authoring.resolvedProductProfile), /Vegan PU Leather/);
    assert.match(JSON.stringify(authoring.resolvedProductProfile), /Perfect For/);
    assert.equal(authoring.classificationContext.fixedProductType, "Bible Cover");
    assert.deepEqual(authoring.classificationContext.eligibleCollections.map(c => c.title), ["Bible Covers", "Christian Designs"]);
    assert.deepEqual(authoring.leafCategories.map(c => c.id), [bookCoverCategory.id]);
    assert.doesNotMatch(observed.envelope.nextAction?.instructions ?? "", /wallet policy active/i);
    await workerRepo.release(worker.token, (await workerRepo.resolveWorkToken(worker.token, claim.envelope.workToken ?? "")).lease, {
      code: "TEST_ADVANCE", retryable: false, requestId: randomUUID(),
    });

    for (const [sourceTitle, error] of [
      ["Personalized NIV Personal Bible | Soft Leather Bible Cover Engraved", ""],
      ["Custom NIV Journal Bible with a deer engraving", ""],
      ["Personalized KJV Bible", "NIV_EDITION_UNCERTAIN"],
      ["Personalized Holy Bible", "NIV_EDITION_UNCERTAIN"],
      ["NIV Bible with separate charge", "NIV_ENGRAVING_OPTIONS_UNSUPPORTED"],
    ] as const) {
      const id = "job-niv-" + sourceTitle;
      const base = makeJob(id, "amazon:B0FMH37Z96:design:" + id, ["Bibles"]);
      const form = { textInputs: [{ id: "name", label: "Custom Name" }] };
      const paidOptionGroups = [{ id: "side", label: error.endsWith("UNSUPPORTED") ? "Gift wrap" : "Where do you want to custom?",
        options: [{ id: "fb", label: "Front & Back", cost: 18 }] }];
      const original = { sourceTitle, categories: ["Bibles"], crawlerUseProductProfiles: true, productProfileResolution: "pending_ai",
        bulletPoints: ["Softcover Bible. Do not copy supplier text."],
        crawlerCustomizerAuditVersion: 2, customization: form, customizationAuditSource: { ...form, pricing: { paidOptionGroups } },
        crawlerClassificationMode: "automatic", variants: [] };
      const job = { ...base, storeId, execution: { ...base.execution, storeId, originalSnapshot: original }, original,
        input: { ...base.input, storeProfile: bagProfile } };
      await pg.query(
        "INSERT INTO gpt_jobs(id,store_id,dedup,status,payload,created_at,provider) VALUES ($1,$2,$3,'PENDING',$4,$5,'codex_mcp')",
        [id, storeId, id, JSON.stringify(job), base.createdAt],
      );
      await workerRepo.enableStore(storeId);
      const agent = await workerRepo.issueToken({ storeId, workerId: "niv", createdBy: "op" });
      const task = await engine.claimWorkspace(agent.token, randomUUID(), { storeId, targetCount: 1 });
      assert.match(task.envelope.nextAction?.instructions ?? "", /nivBibleHints/);
      const hints = (task.envelope.workspace as { nivBibleHints: { translation: string } }).nivBibleHints;
      assert.equal(hints.translation, sourceTitle.includes("KJV") ? "other" : sourceTitle.includes("NIV") ? "niv" : "unknown");
      const response = await engine.analyzeAndResearch(agent.token, task.envelope.workToken ?? "", randomUUID(), {
        analysis: {
          physicalProductIdentity: "Bible", visualEntities: "engraved cross", sceneContext: "table",
          identityCandidates: ["Bible"], excludedSceneEntities: ["table"], confidence: 0.97, reviewRequired: false,
          typography: { visibleTexts: ["Holy Bible"], customizationSampleTexts: [], styleSummary: "plain lettering" },
          shoppingContext: { targetAudience: ["readers"], suitableOccasions: ["graduation"],
            useCases: ["reading"], buyerIntentKeywords: ["custom Bible"] },
          evidence: [{ imageId: "img-1", observation: "Bound Bible with embossed personal name" }],
        },
        keywordSeeds: ["personalized Bible"], taxonomyQueries: ["book covers"],
        customizerAssessment: { decision: { action: "keep_current" }, confidence: 1, hasVisibleCustomizationEvidence: true,
          imageObservation: "Name on cover", reason: "The name is editable.", sourceEvidence: ["Custom Name"] },
        productProfileDecision: { status: "matched", profileKey: "preaureum_niv_engraved_bible_v1", confidence: 0.95,
          imageIds: ["img-1"], visualReason: "Bound book with visible pages.", usedBreadcrumbFallback: false },
      });
      if (error) {
        assert.equal(response.envelope.status, "WAITING_INPUT");
        assert.equal(response.envelope.stopReason, error);
        continue;
      }
      assert.equal(response.envelope.stage, "AUTHOR_AND_SUBMIT");
      const bible = response.envelope.authoringContext as typeof authoring;
      assert.equal(bible.resolvedProductProfile.variantCount, 2);
      assert.equal(bible.resolvedProductProfile.requiredCollectionHandle, "niv-engraved-bibles");
      assert.equal(bible.classificationContext.fixedProductType, "NIV Engraved Bible");
      assert.deepEqual(bible.classificationContext.eligibleCollections.map(c => c.title), ["NIV Engraved Bibles", "Christian Designs"]);
      assert.deepEqual(bible.leafCategories.map(c => c.id), ["gid://shopify/TaxonomyCategory/me-1-3"]);
      const inspected = await engine.inspectCategory(agent.token, task.envelope.workToken ?? "", bible.leafCategories[0].id);
      assert.deepEqual(inspected.attributeEvidence?.[0]?.labels, ["Soft"]);
      assert.deepEqual(bible.leafCategories[0].attributeEvidence, inspected.attributeEvidence);
      assert.doesNotMatch(JSON.stringify(bible.leafCategories), /supplier text/i);
      await workerRepo.release(agent.token, (await workerRepo.resolveWorkToken(agent.token, task.envelope.workToken ?? "")).lease, {
        code: "TEST_ADVANCE", retryable: false, requestId: randomUUID(),
      });
    }

    for (const [verdict, count, extraCharge] of [["visible", 4, false], ["absent", 2, false],
      ["uncertain", 0, false], ["visible", 0, true]] as const) {
      const id = "job-note-" + verdict + (extraCharge ? "-foil" : "");
      const base = makeJob(id, "amazon:B0H2YYVYJQ:color:" + id, ["Journals"]);
      const form = { textInputs: [{ id: "name", label: "Enter Name" }] };
      const paidOptionGroups = [
        { id: "set", label: "Choose Book Set Options", options: [{ id: "pen", label: "With pen", cost: 8.99 }] },
        { id: "color", label: "Choose Color", options: [{ id: "black", label: "Black", cost: 0.99 }] },
        { id: "pack", label: "Choose Pack 2", options: [{ id: "two", label: "Pack 2", cost: 12 }] },
        { id: "card", label: "Add Greeting Card", options: [{ id: "card", label: "Christmas", cost: 3 }] },
        ...(extraCharge ? [{ id: "foil", label: "Gold Foil", options: [{ id: "gold", label: "Gold", cost: 4 }] }] : []),
      ];
      const original = { categories: ["Journals"], crawlerUseProductProfiles: true, productProfileResolution: "pending_ai",
        crawlerCustomizerAuditVersion: 2, customization: form, customizationAuditSource: { ...form, pricing: { paidOptionGroups } },
        crawlerClassificationMode: "automatic", variants: [] };
      const note = { ...base, storeId, execution: { ...base.execution, storeId, originalSnapshot: original }, original,
        input: { ...base.input, storeProfile: bagProfile } };
      await pg.query(
        "INSERT INTO gpt_jobs(id,store_id,dedup,status,payload,created_at,provider) VALUES ($1,$2,$3,'PENDING',$4,$5,'codex_mcp')",
        [id, storeId, id, JSON.stringify(note), base.createdAt],
      );
      await workerRepo.enableStore(storeId);
      const agent = await workerRepo.issueToken({ storeId, workerId: id, createdBy: "op" });
      const task = await engine.claimWorkspace(agent.token, randomUUID(), { storeId, targetCount: 1 });
      assert.equal(task.envelope.stage, "OBSERVE_AND_ANALYZE", task.envelope.stopReason);
      assert.match(task.envelope.nextAction?.instructions ?? "", /notebookSet/);
      const response = await engine.analyzeAndResearch(agent.token, task.envelope.workToken ?? "", randomUUID(), {
        analysis: {
          physicalProductIdentity: "Notebook", visualEntities: "Floral notebook", sceneContext: "table",
          identityCandidates: ["Notebook"], excludedSceneEntities: ["table"], confidence: 0.97, reviewRequired: false,
          typography: { visibleTexts: [], customizationSampleTexts: [], styleSummary: "plain lettering" },
          shoppingContext: { targetAudience: ["writers"], suitableOccasions: ["graduation"],
            useCases: ["journaling"], buyerIntentKeywords: ["floral notebook"] },
          evidence: [{ imageId: "img-1", observation: verdict === "visible" ? "Notebook and pen in box" : "Notebook", notebookSet: verdict }],
        },
        keywordSeeds: ["floral notebook"], taxonomyQueries: ["notebook"],
        customizerAssessment: { decision: { action: "keep_current" }, confidence: 1, hasVisibleCustomizationEvidence: true,
          imageObservation: "Name on cover", reason: "The name is editable.", sourceEvidence: ["Enter Name"] },
        productProfileDecision: { status: "matched", profileKey: "preaureum_notebook_v1", confidence: 0.95, imageIds: ["img-1"],
          visualReason: "Bound journal with visible pages.", usedBreadcrumbFallback: false },
      });
      if (!count) {
        assert.equal(response.envelope.status, "WAITING_INPUT");
        assert.equal(response.envelope.stopReason, extraCharge ? "PROFILE_PERSONALIZATION_CONFLICT" : "NOTEBOOK_SET_UNCERTAIN");
        continue;
      }
      assert.equal(response.envelope.stage, "AUTHOR_AND_SUBMIT");
      const notebook = response.envelope.authoringContext as typeof authoring;
      assert.equal(response.envelope.authoringContext?.personalizationVerdict, "verified_custom");
      assert.equal(notebook.resolvedProductProfile.variantCount, count);
      assert.equal(notebook.resolvedProductProfile.requiredCollectionHandle, "notebooks");
      assert.match(JSON.stringify(notebook.resolvedProductProfile), /Perfect For/);
      assert.match(JSON.stringify(notebook.resolvedProductProfile), /Vegan PU Leather/);
      assert.equal(notebook.classificationContext.fixedProductType, "Notebook");
      assert.deepEqual(notebook.classificationContext.eligibleCollections.map(c => c.title), ["Notebook", "Christian Designs"]);
      assert.deepEqual(notebook.leafCategories.map(c => c.id), ["gid://shopify/TaxonomyCategory/os-4-9-9-3"]);
      await workerRepo.release(agent.token, (await workerRepo.resolveWorkToken(agent.token, task.envelope.workToken ?? "")).lease, {
        code: "TEST_ADVANCE", retryable: false, requestId: randomUUID(),
      });
    }
  } finally {
    await pg.close();
  }
});

test("mixed material doormats use the first image only and default to regular", () => {
  const snapshot = { customizationAuditSource: { pricing: { paidOptionGroups: [{
    label: "Choose Doormat Material", options: [{ label: "Coir Doormat" }, { label: "Standard Doormat" }],
  }] } } };
  for (const [matSurface, key] of [["uncertain", REGULAR_MAT], ["regular", REGULAR_MAT], ["coir", COIR_MAT]]) {
    const analysis = { evidence: [{ imageId: "other", observation: "Fibers", matSurface: "coir" },
      { imageId: "first", observation: "Main surface", matSurface }] };
    assert.equal(resolveMatSurface(COIR_MAT, "amazon", snapshot, analysis, ["first", "other"]), key);
  }
});
