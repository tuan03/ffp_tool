import { COIR_MAT, isMat, REGULAR_MAT } from "./rug-specifications";
import { hasMixedMatMaterials } from "./size-branches";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Surface evidence can refine a doormat, never the form of a different rug.
export function resolveMatSurface(key: string, source: string, snapshot: unknown, analysis: unknown, imageIds: readonly string[]): string | undefined {
  if (!isMat(key) || source === "manual") return key;
  const product = record(snapshot) ? snapshot : {};
  if (source === "etsy" && (product.chillgenMatChoice === COIR_MAT || product.chillgenMatChoice === REGULAR_MAT)) {
    return product.chillgenMatChoice;
  }
  if (product.chillgenPresetLocked === true && isMat(product.preset)) return key;
  const details = record(product.productDetails) ? product.productDetails : {};
  const materials = Object.entries(details).filter(([name]) => /^(?:surface material|material(?: type)?|fabric type)$/i.test(name.trim()))
    .map(([, value]) => String(value)).join(" ");
  const copy = [product.sourceTitle, product.title, product.description, product.bulletPoints].flat()
    .filter(value => typeof value === "string").join(" ");
  const coir = /\b(?:coir|coconut[- ]+fib(?:er|re)s?)\b(?![- ]+(?:brush|cleaner|accessor|design|motif|print|pattern))/i;
  const coirText = product.preset === COIR_MAT || coir.test(materials) || coir.test(copy);
  const regularText = !coirText && /\b(?:polyester|microfiber|cotton)\b/i.test(materials);
  const mixed = source === "amazon" && hasMixedMatMaterials(product.customizationAuditSource ?? product.customization);
  const surfaces = new Set<string>();
  if (record(analysis) && Array.isArray(analysis.evidence)) {
    for (const entry of analysis.evidence) {
      if (record(entry) && typeof entry.imageId === "string" && imageIds.includes(entry.imageId)
          && typeof entry.observation === "string" && entry.observation.trim() && typeof entry.matSurface === "string") {
        if (mixed && entry.imageId !== imageIds[0]) continue;
        surfaces.add(entry.matSurface);
      }
    }
  }
  if (mixed) return surfaces.size === 1 && surfaces.has("coir") ? COIR_MAT : REGULAR_MAT;
  if ((coirText || surfaces.has("coir")) && (surfaces.has("regular") || regularText)) return undefined;
  return coirText || surfaces.has("coir") ? COIR_MAT : REGULAR_MAT;
}
