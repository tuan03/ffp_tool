import { createHash } from "node:crypto";

import { canonicalizeJson } from "../canonical-json";
import type { CustomizationOptionGroup, ProductCustomization } from "../../src/modules/customization-normalizer";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** The profile owns pricing. Remove storefront options and seller notes without leaving dangling form references. */
export function projectStoreForm(
  form: ProductCustomization,
  isStoreOption: (group: CustomizationOptionGroup) => boolean,
  excluded?: ReadonlySet<string>,
): ProductCustomization | null {
  const removed = new Set<string>(excluded);
  const rememberId = (id: unknown): void => {
    if (typeof id === "string" && id) removed.add(id);
  };
  const keep = (id: unknown): boolean => typeof id !== "string" || !removed.has(id);
  const textInputs = (form.textInputs ?? []).filter(input => {
    if (!keep(input.id)) return false;
    if (!(input.required !== true && /^contact us[.!:]?$/i.test(input.label?.trim() ?? ""))
      && !/^(?:message|note)\s+to\s+(?:the\s+)?seller\b/i.test(input.label?.trim() ?? "")) return true;
    rememberId(input.id);
    return false;
  });
  const imageInputs = records(form.imageInputs).filter(field => keep(field.id));
  const remainingFields = [...records(textInputs), ...imageInputs, ...records(form.optionGroups)];
  const inPath = (field: Record<string, unknown>, id: unknown): boolean => !!id && (field.groupId === id
    || (Array.isArray(field.ancestors) && field.ancestors.includes(id)));
  for (const note of records(form.textInputs).filter(field => !keep(field.id))) {
    if (!remainingFields.some(field => field.placementId === note.placementId)) rememberId(note.placementId);
    for (const group of [...records(form.fontGroups), ...records(form.colorGroups)]) {
      if (inPath(note, group.groupId) && !remainingFields.some(field => inPath(field, group.groupId))) rememberId(group.id);
    }
    for (const surface of records(form.surfaces)) {
      if (inPath(note, surface.id) && !remainingFields.some(field => inPath(field, surface.id))
        && !records(form.placements).some(p => p.surfaceId === surface.id && keep(p.id))) rememberId(surface.id);
    }
  }
  const optionGroups = (form.optionGroups ?? []).filter(group => !isStoreOption(group));
  // Some sellers number choices from zero in every selector.
  const retainedChoices = new Set<unknown>(optionGroups.flatMap(group => group.options.map(choice => choice.id)));
  const removedGroups = [
    ...(form.optionGroups ?? []).filter(group => !optionGroups.includes(group)),
    ...records(form.pricing?.paidOptionGroups), ...records(form.pricingGroups),
  ];
  for (const group of removedGroups) {
    rememberId(group.id);
    for (const choice of records(group.options)) {
      if (!retainedChoices.has(choice.id)) rememberId(choice.id);
    }
  }
  if (!textInputs.length && !optionGroups.length && !imageInputs.length
    && ![...records(form.fontGroups), ...records(form.colorGroups)].some(field => keep(field.id))) return null;

  const cleaned: Record<string, unknown> = { ...form, textInputs, optionGroups };
  delete cleaned.pricing;
  delete cleaned.pricingGroups;
  delete cleaned.fingerprint;
  for (const key of ["componentTypes", "componentParent", "regexChoices"]) {
    const map = form[key];
    if (isRecord(map)) cleaned[key] = Object.fromEntries(Object.entries(map).filter(([id, value]) => keep(id) && keep(value)));
  }
  for (const key of ["controlOrder", "textInputs", "imageInputs", "optionGroups", "colorGroups", "fontGroups", "placements", "surfaces", "regexChoices"]) {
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
