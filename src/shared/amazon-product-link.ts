interface ProductSource {
  readonly sourcePlatform?: string;
  readonly asin?: string;
  readonly parentAsin?: string;
  readonly splitContext?: { readonly sourceAsins?: readonly string[] };
  readonly sourceVariants?: readonly { readonly asin: string }[];
}

export function productAsin(product: ProductSource): string {
  if (product.sourcePlatform === "etsy") return "";
  const parent = product.parentAsin?.trim().toUpperCase();
  const codes = [product.asin, product.splitContext?.sourceAsins?.[0], product.sourceVariants?.[0]?.asin];
  for (const value of codes) {
    const code = value?.trim().toUpperCase();
    if (code && code !== parent && /^[A-Z0-9]{10}$/.test(code)) return code;
  }
  return parent || product.asin || "";
}

export function amazonProductUrl(asin?: string): string | undefined {
  const code = asin?.trim().toUpperCase();
  return code && /^[A-Z0-9]{10}$/.test(code) ? "https://www.amazon.com/dp/" + code : undefined;
}
