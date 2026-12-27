import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EtsyVariantPreview } from "../components/EtsyVariantPreview";
import type { CrawlProduct } from "../../../modules/customization-normalizer";

test("Review keeps color in Etsy Customize while projecting other questions and hiding the preview for Amazon", () => {
  const product: CrawlProduct = {sourcePlatform:"etsy",sourceProductId:"1234567890",title:"Test",
    variants:[{price:24,options:{Size:"M"},sourceVariantId:"12345678"}],
    customization:{hasCustomization:true,optionGroups:[{id:"color",label:"Color",required:true,
      options:[{id:"red",label:"Red",cost:0.99},{id:"blue",label:"Blue"}]}]},
  };
  const preview = (product: CrawlProduct) => renderToStaticMarkup(createElement(EtsyVariantPreview, { product }));
  const html = preview(product);
  assert.match(html, /1 biến thể Shopify/);
  assert.match(html, /màu trong Customize.*không tính thêm phí/i);
  assert.doesNotMatch(html, /Size · Color|Không cần popup/);
  const pattern = { id: "pattern", label: "Pattern", required: true,
    options: [{ id: "a", label: "Leaves" }, { id: "b", label: "Dots" }] };
  const mixed = preview({ ...product, customization: { optionGroups: [...(product.customization?.optionGroups ?? []), pattern] } });
  assert.match(mixed, /2 biến thể Shopify/);
  assert.match(mixed, /Size · Pattern/);
  assert.match(mixed, /màu trong Customize/i);
  assert.match(preview({ ...product, customization: { optionGroups: [pattern] } }), /Không cần popup Customize/);
  assert.equal(renderToStaticMarkup(createElement(EtsyVariantPreview,{product:{...product,sourcePlatform:"amazon"}})),"");
});
