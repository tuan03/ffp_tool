import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AmazonAsinLink, AmazonAsinText } from "../AmazonAsinLink";

test("Amazon identifiers open canonical product pages in independent tabs", () => {
  const html = renderToStaticMarkup(createElement(AmazonAsinLink, { asin: "B0H2B1378K" }));
  assert.match(html, /href="https:\/\/www.amazon.com\/dp\/B0H2B1378K"/);
  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noopener noreferrer"/);
});

test("queue labels preserve text and link the identifiers only", () => {
  const html = renderToStaticMarkup(createElement(AmazonAsinText, { text: "ASIN B000000001 · B000000002 BLACKBERRY" }));
  assert.equal(html.match(/<a /g)?.length, 2);
  assert.match(html, /<\/a> BLACKBERRY$/);
});

test("Etsy listings and invalid values remain text", () => {
  for (const asin of ["1234567890", "B0H2B1378K?redirect", "unknown"]) {
    assert.equal(renderToStaticMarkup(createElement(AmazonAsinLink, { asin })), asin);
  }
  assert.match(renderToStaticMarkup(createElement(AmazonAsinLink, { asin: "1234567890", amazon: true })), /<a /);
});
