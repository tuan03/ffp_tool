import assert from "node:assert/strict";
import test from "node:test";

import { buildCrawlerKeywordResearch } from "../seo-worker/crawler-keywords";
import { compileStageInstructions } from "../seo-worker/prompt-compiler";

test("crawler research balances seeds and removes shopping destinations before shortlisting", () => {
  const seeds = ["floral blanket", "rose throw"];
  const { candidates, suggestionsBySeed } = buildCrawlerKeywordResearch(seeds, {
    "floral blanket": ["FLORAL  blanket", "floral blanket at Walmart", "floral blanket canada", "floral blanket near me",
      "floral blanket UK", "floral blanket amazon", "floral blanket walgreens", "floral blanket Etsy",
      "floral blanket with leaves", "floral blanket design", "floral blanket for mom"],
    "rose throw": ["rose throw in pink", "Rose throw in pink", "rose throw with petals"],
  });
  assert.deepEqual(candidates, [...seeds, "floral blanket with leaves", "rose throw in pink",
    "floral blanket design", "rose throw with petals", "floral blanket for mom"]);
  assert.equal(Object.values(suggestionsBySeed).flat().length, 5);
});

test("crawler research uses later suggestions, bounds the pool and tolerates no suggestions", () => {
  const seeds = ["rose throw", "red throw", "petal blanket", "garden throw", "pink rug"];
  const research = buildCrawlerKeywordResearch(seeds, Object.fromEntries(seeds.map(seed => [
    seed, Array.from({ length: 20 }, (_, i) => seed + " design " + i),
  ])));
  assert.equal(research.candidates.length, 50);
  assert.equal(research.candidates[9], "pink rug design 0");
  assert.ok(research.candidates.includes("pink rug design 8"));
  assert.deepEqual(buildCrawlerKeywordResearch(["Canada flag blanket"], {}).candidates, ["Canada flag blanket"]);
});

test("both crawler prompts allow shared targets and independent evidence-based alternatives", () => {
  for (const source of ["amazon", "etsy"]) {
    const instructions = compileStageInstructions({ stage: "AUTHOR_AND_SUBMIT", source, hasCustomizerAudit: false, hasWalletPolicy: false });
    assert.match(instructions, /alreadyUsed/);
    assert.match(instructions, /outside the list/);
    assert.doesNotMatch(instructions, /non-conflicting/);
  }
});
