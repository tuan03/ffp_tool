import { createHash } from "node:crypto";

import { canonicalizeJson } from "../canonical-json";
import type { ProductCustomization } from "../../src/modules/customization-normalizer";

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
  const pricing = isRecord(form.pricing) ? form.pricing : {};
  const paid = [...records(pricing.paidOptionGroups), ...records(form.pricingGroups)];
  return paid.some(group => !isStoreOption(String(group.label)));
}

/** Project only storefront choices and seller correspondence out of the normalized form.
 * Preserve the source groups and their original placement and conditional graph. */
export function projectNotebookForm(form: ProductCustomization | null): ProductCustomization | null {
  if (!form) return null;
  const removed = new Set<string>();
  const rememberId = (id: unknown): void => {
    if (typeof id === "string" && id) removed.add(id);
  };
  const keep = (id: unknown): boolean => typeof id !== "string" || !removed.has(id);
  const textInputs = (form.textInputs ?? []).filter(input => {
    if (!/^(?:message|note)\s+to\s+(?:the\s+)?seller\b/i.test(input.label?.trim() ?? "")) return true;
    rememberId(input.id);
    return false;
  });
  const optionGroups = (form.optionGroups ?? []).filter(group => !isStoreOption(group.label));
  const removedGroups = [
    ...(form.optionGroups ?? []).filter(group => !optionGroups.includes(group)),
    ...records(form.pricing?.paidOptionGroups), ...records(form.pricingGroups),
  ];
  for (const group of removedGroups) {
    rememberId(group.id);
    for (const choice of records(group.options)) rememberId(choice.id);
  }
  if (!textInputs.length && !optionGroups.length && !form.imageInputs?.length
    && !form.fontGroups?.length && !form.colorGroups?.length) return null;

  const cleaned: Record<string, unknown> = { ...form, textInputs, optionGroups };
  delete cleaned.pricing;
  delete cleaned.pricingGroups;
  delete cleaned.fingerprint;
  for (const key of ["componentTypes", "componentParent", "regexChoices"]) {
    const map = form[key];
    if (isRecord(map)) cleaned[key] = Object.fromEntries(Object.entries(map).filter(([id, value]) => keep(id) && keep(value)));
  }
  for (const key of ["controlOrder", "textInputs", "imageInputs", "optionGroups", "colorGroups", "fontGroups", "placements", "regexChoices"]) {
    const entries = cleaned[key];
    if (!Array.isArray(entries)) continue;
    cleaned[key] = entries.filter(entry => !isRecord(entry) || (keep(entry.id) && keep(entry.componentId)))
      .map((entry: unknown) => isRecord(entry) && Array.isArray(entry.ancestors)
        ? { ...entry, ancestors: entry.ancestors.filter(keep) } : entry);
  }
  if (Array.isArray(form.conditionalRules)) {
    cleaned.conditionalRules = records(form.conditionalRules).filter(rule => {
      const matcher = isRecord(rule.matcher) ? rule.matcher : {};
      return keep(rule.ownerComponentId) && keep(rule.dependentId) && keep(matcher.componentIdentifier)
        && keep(matcher.optionId) && keep(matcher.optionIdentifier)
        && (!Array.isArray(matcher.choiceIds) || matcher.choiceIds.every(keep));
    });
  }
  if (form.fingerprint) cleaned.fingerprint = createHash("sha256").update(canonicalizeJson(cleaned)).digest("hex").slice(0, 16);
  return cleaned;
}
