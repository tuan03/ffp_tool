import { BAG_KEY, isNotebookProfile, NIV_COLLECTION, NOTEBOOK_KEY, NOTEBOOK_SET_KEY, WALLET_KEY } from "./store-presets";

import type { SalesPolicy } from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolvePreaureumChoice(
  key: string, source: string, snapshot: unknown, analysis: unknown, viewedIds: readonly string[],
): string | undefined {
  if (isNotebookProfile(key)) {
    const mainId = viewedIds[0];
    if (!mainId || !isRecord(analysis) || !Array.isArray(analysis.evidence)) return undefined;
    const observations = analysis.evidence.filter((entry: unknown) => isRecord(entry) && entry.imageId === mainId);
    const main: unknown = observations[0];
    if (observations.length !== 1 || !isRecord(main) || typeof main.observation !== "string" || !main.observation.trim()) return undefined;
    if (main.notebookSet === "visible") return NOTEBOOK_SET_KEY;
    if (main.notebookSet === "absent") return NOTEBOOK_KEY;
    return undefined;
  }
  if (key !== BAG_KEY && key !== WALLET_KEY) return key;
  const visible = isRecord(analysis) && Array.isArray(analysis.evidence) && analysis.evidence.some((entry: unknown) =>
    isRecord(entry) && typeof entry.imageId === "string" && viewedIds.includes(entry.imageId)
    && entry.matchingWallet === "visible" && typeof entry.observation === "string" && entry.observation.trim());
  const confirmed = source === "amazon" && isRecord(snapshot) && snapshot.handbagWalletOption === true;
  return visible || confirmed ? WALLET_KEY : BAG_KEY;
}

export function profileAdjustments(policy: SalesPolicy | undefined, priceAddition: number, discountPercent: number):
{ readonly priceAddition: number; readonly discountPercent: number } {
  return policy?.fixedPrices ? { priceAddition: 0, discountPercent: 0 } : { priceAddition, discountPercent };
}

export function profileCollections<T extends { readonly title: string; readonly handle?: string }>(
  collections: readonly T[], policy?: SalesPolicy,
): readonly T[] {
  if (!policy) return collections;
  const required = collections.find(c => c.handle === policy.requiredCollectionHandle);
  if (!required) throw new Error("PROFILE_COLLECTION_REQUIRED");
  const unrelated = /\b(?:hand\s?bags?|totes?|satchels?|purses?|wallets?|notebooks?|engraved bibles?|bibles)\b/i;
  const isBible = policy.requiredCollectionHandle === NIV_COLLECTION;
  const excludeCovers = policy.requiredCollectionHandle === "notebooks" || isBible;
  return [required, ...collections.filter(c => c.handle !== required.handle && !unrelated.test(c.title)
    && !(excludeCovers && /\b(?:bible|book)\s+(?:covers?|cases?|bags?|sleeves?)\b/i.test(c.title))
    && !(isBible && /\b(?:journals?|KJV|NKJV|ESV|NLT|NASB|NRSV)\b/i.test(c.title)))];
}
