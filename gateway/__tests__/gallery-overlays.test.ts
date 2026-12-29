import assert from "node:assert/strict";
import test from "node:test";

import { collectGalleryOverlays } from "../../scripts/pipeline-gallery-overlays";
import { requireGalleryChecks } from "../seo-worker/gallery-overlays";
import { workerAnalysisSchema } from "../seo-worker/mcp-server";
import { compileStageInstructions } from "../seo-worker/prompt-compiler";

const region = { left: 830, top: 15, right: 985, bottom: 170, shape: "ellipse" };
const overlays = { tiled: true, regions: [region] };
const evidence = { imageId: "detail", observation: "Bag and wallet", overlays };

test("new crawler work must check all photos exactly once and older checkpoints remain usable", () => {
  const snapshot = { crawlerGalleryOverlayVersion: 1 };
  const clean = { imageId: "main", overlays: { tiled: false, regions: [] } };
  const ids = ["main", "detail"];
  requireGalleryChecks({}, [], ids);
  requireGalleryChecks(snapshot, [evidence, clean], ids);
  for (const missing of [[evidence], [evidence, clean, clean], [evidence, { imageId: "main" }]]) {
    assert.throws(() => requireGalleryChecks(snapshot, missing, ids), /GALLERY_CHECK_REQUIRED/);
  }
});

test("Amazon and Etsy ask for per-image overlay evidence without changing Auto SEO", () => {
  for (const source of ["amazon", "etsy", "auto_seo"]) {
    const prompt = compileStageInstructions({
      source, stage: "OBSERVE_AND_ANALYZE", hasCustomizerAudit: false, hasWalletPolicy: false,
    });
    assert.equal(prompt.includes("overlays"), source !== "auto_seo");
  }
  const schema = workerAnalysisSchema.shape.evidence;
  assert.deepEqual(schema.parse([evidence]), [evidence]);
  for (const invalid of [{ left: -1 }, { bottom: 1001 }, { right: 100 }, { shape: "script" }]) {
    assert.equal(schema.safeParse([{ ...evidence, overlays: { ...overlays, regions: [{ ...region, ...invalid }] } }]).success, false);
  }
});

test("only the original image URL receives its own detections, including on reordered galleries", () => {
  const images = [{ id: "main", url: "https://example.test/a" }, { id: "detail", url: "https://example.test/b" }];
  const clean = { imageId: "main", overlays: { tiled: false, regions: [] } };
  assert.deepEqual(collectGalleryOverlays({ evidence: [evidence, clean] }, images), { [images[1].url]: overlays });
  assert.deepEqual(collectGalleryOverlays({ evidence: [evidence] }, [images[0]]), {});
  assert.deepEqual(collectGalleryOverlays(undefined, images), {});
});
