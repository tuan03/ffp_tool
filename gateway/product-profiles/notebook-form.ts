import type { ProductCustomization } from "../../src/modules/customization-normalizer";

import { isColorGroup, projectFormColors } from "./color-form";
import { projectStoreForm } from "./store-form";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function isStoreOption(label: string): boolean {
  return /^(?:(?:select|choose)(?: your)? )?(?:(?:book|notebook) set(?: option)?|print(?:ing)? side)\b/i.test(label.trim());
}

export function hasUnsupportedNotebookPricing(form: unknown): boolean {
  if (!isRecord(form)) return false;
  const projected = projectFormColors(form);
  const paid = [...records(projected?.pricing?.paidOptionGroups), ...records(projected?.pricingGroups)];
  return paid.some(group => !isStoreOption(String(group.label)));
}

/** Project only storefront choices and seller correspondence out of the normalized form.
 * Preserve the source groups and their original placement and conditional graph. */
export function projectNotebookForm(source: ProductCustomization | null): ProductCustomization | null {
  const form = projectFormColors(source);
  if (!form) return null;
  return projectStoreForm(form, group => isStoreOption(group.label) && !isColorGroup(group));
}
