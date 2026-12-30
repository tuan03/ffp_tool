import assert from "node:assert/strict";
import test from "node:test";
import { chooseDrafts, rankedSelection, selectionSpan } from "../draft-selection";

test("range, page and inverse preserve other selections and never substitute an unavailable row", () => {
  const ids = Array.from({length:441}, (_,i) => String(i+1));
  const chosen = chooseDrafts(["other"], ids, "range", 201, 400);
  assert.deepEqual(chosen, ["other", ...ids.slice(200,400)]);
  assert.deepEqual(chooseDrafts(chosen, ids, "invert"), ["other", ...ids.slice(0,200), ...ids.slice(400)]);
  assert.deepEqual(chooseDrafts(["other", "1"], ids.slice(0,40), "remove"), ["other"]);
  assert.deepEqual(rankedSelection([{gid:"a",rank:1},{gid:"b",rank:2},{gid:"c",rank:null}],2,id=>id!=="a"),["b"]);
});

test("shift-click spans pages in either direction, skips locked and ignores a hidden anchor", () => {
  const rows = Array.from({length:90}, (_, i) => ({ gid: String(i + 1) }));
  const ready = (gid: string) => gid !== "41";
  assert.deepEqual(selectionSpan(rows, "42", "39", ready), ["39", "40", "42"]);
  assert.deepEqual(selectionSpan(rows, "absent", "42", ready), ["42"]);
  assert.deepEqual(selectionSpan(rows, "", "41", ready), []);
});
