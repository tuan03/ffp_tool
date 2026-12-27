// Keep the same label rules as the crawler for saved forms received from older agents.
const OTHER_CHARGE = /\b(?:sizes?|dimensions?|quantity|pack|bundle|add|upgrade|extra|remove|removal|full\s+colou?r|colou?r\s+print(?:ing)?|print(?:ing)?\s+side|set\s+options?)\b/i;
const MIXED_FIELD = /(?:\b(?:and|with|or|plus)\b|[&/+])\s*(?:material|style|type|pen|wallet|strap|set)\b|\b(?:material|style|type)\s*(?:and|or|[&/+])\s*colou?r/i;

export function isCustomizationColor(label: unknown): boolean {
  if (typeof label !== "string") return false;
  const name = label.replace(/[_-]/g, " ");
  return /\bcolou?r(?:way)?s?\b|\bmàu\b/i.test(name) && !OTHER_CHARGE.test(name) && !MIXED_FIELD.test(name);
}

export function withoutColorFee(label: string): string {
  return label.replace(/(?:[(\[]\s*)?\+\s*(?:US)?\$\s*\d+(?:[.,]\d+)?\s*[)\]]?\s*$/i, "").trim() || label;
}

export function freeColorChoice<T extends { readonly label: string; readonly price?: unknown; readonly cost?: unknown }>(
  choice: T,
): Omit<T, "cost" | "price"> & { price?: { amount: number; raw: string; currency: string } } {
  const { cost, price, ...rest } = choice;
  const currency = price && typeof price === "object" && "currency" in price && typeof price.currency === "string"
    ? price.currency : "USD";
  return { ...rest, label: withoutColorFee(choice.label),
    ...(price != null || cost != null ? { price: { amount: 0, raw: "$0.00", currency } } : {}) };
}
