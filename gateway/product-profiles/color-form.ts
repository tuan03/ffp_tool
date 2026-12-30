import { createHash } from "node:crypto";

import { freeColorChoice, isCustomizationColor, withoutColorFee } from "../../src/shared/customization-color";
import { canonicalizeJson } from "../canonical-json";
import type { CustomizationOptionGroup, ProductCustomization } from "../../src/modules/customization-normalizer";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

export function isColorGroup(group: unknown): group is CustomizationOptionGroup {
  return record(group) && typeof group.id === "string" && Boolean(group.id.trim())
    && isCustomizationColor(group.label) && Array.isArray(group.options) && group.options.length > 0
    && group.options.every((choice: unknown) => record(choice) && typeof choice.id === "string"
      && Boolean(choice.id.trim()) && typeof choice.label === "string" && Boolean(choice.label.trim()));
}

function freeGroup(group: CustomizationOptionGroup): CustomizationOptionGroup {
  return { ...group, label: withoutColorFee(group.label), options: group.options.map(freeColorChoice) };
}

function restoreReferences(form: ProductCustomization, source: ProductCustomization, groups: readonly CustomizationOptionGroup[]): ProductCustomization {
  const ids = new Set(groups.map(group => group.id));
  // Compiled forms can omit the container which owns the color's display rule.
  const containers = Object.entries(record(source.componentTypes) ? source.componentTypes : {})
    .filter(([, type]) => typeof type === "string" && type.endsWith("ContainerComponent"));
  const types = { ...Object.fromEntries(containers), ...(record(form.componentTypes) ? form.componentTypes : {}) };
  const parents = Object.entries(record(source.componentParent) ? source.componentParent : {})
    .filter(([id, parent]) => Object.hasOwn(types, id) && typeof parent === "string" && Object.hasOwn(types, parent));
  const rules = records(source.conditionalRules).filter(rule => {
    const refs = [rule.ownerComponentId, rule.dependentId, record(rule.matcher) && rule.matcher.componentIdentifier];
    return refs.some(id => ids.has(String(id))) && refs.every(id => Object.hasOwn(types, String(id)));
  });
  const allRules = [...records(form.conditionalRules), ...rules];
  const urls = new Set(groups.flatMap(group => group.options.flatMap(option => [option.thumbnailImage?.url, option.overlayImage?.url])));
  const assets = Array.isArray(source.assets) ? source.assets.filter(asset => asset?.url && urls.has(asset.url)
    && !(Array.isArray(form.assets) && form.assets.some(current => current?.url === asset.url))) : [];
  return {
    componentTypes: types,
    ...(parents.length ? { componentParent: { ...Object.fromEntries(parents), ...(record(form.componentParent) ? form.componentParent : {}) } } : {}),
    ...(rules.length ? { conditionalRules: [...new Map(allRules.map(rule => [canonicalizeJson(rule), rule])).values()] } : {}),
    ...(assets.length ? { assets: [...(Array.isArray(form.assets) ? form.assets : []), ...assets] } : {}),
  };
}

/** Older agents moved priced colors out of the control order. Use the seller's component order
 * when the captured form does not already place the color selector. */
export function projectFormColors(form: ProductCustomization | null, source?: ProductCustomization | null): ProductCustomization | null {
  const designIds = form?.pricing?.designSelection?.choiceGroupIds;
  return projectFreeOptions({ form, source, include: (group): group is CustomizationOptionGroup =>
    isColorGroup(group) && !(Array.isArray(designIds) && designIds.includes(group.id)) });
}

export function projectFreeOptions({ form, source, include }: {
  form: ProductCustomization | null;
  source?: ProductCustomization | null;
  include: (group: unknown) => group is CustomizationOptionGroup;
}): ProductCustomization | null {
  if (!form) return null;
  const paid = Array.isArray(form.pricing?.paidOptionGroups) ? form.pricing.paidOptionGroups : [];
  const legacy = records(form.pricingGroups);
  const existing = Array.isArray(form.optionGroups) ? form.optionGroups : [];
  const missing = new Map<string, CustomizationOptionGroup>();
  for (const group of [...paid, ...legacy, ...(source?.optionGroups ?? [])]) {
    if (!include(group) || existing.some(current => current?.id === group.id) || missing.has(group.id)) continue;
    missing.set(group.id, { type: "OptionChooserComponent", required: false,
      displayHint: group.options.every(choice => choice.overlayImage || choice.thumbnailImage) ? "choice-grid" : "select",
      ...freeGroup(group) });
  }
  if (!missing.size && !existing.some(include)) return form;
  const optionGroups = existing.map(group => include(group) ? freeGroup(group) : group);
  const projected: Record<string, unknown> = { ...form, optionGroups };
  if (paid.some(include)) projected.pricing = { ...form.pricing, paidOptionGroups: paid.filter(g => !include(g)) };
  if (legacy.some(include)) projected.pricingGroups = legacy.filter(g => !include(g));
  if (missing.size) {
    const types = record(form.componentTypes) ? form.componentTypes : {};
    const order = records(form.controlOrder);
    const reference = records(source?.controlOrder).map(entry => String(entry.id));
    const positions = reference.length ? reference : Object.keys(types);
    for (const group of missing.values()) {
      if (!order.some(entry => entry.id === group.id)) {
        const position = positions.indexOf(group.id);
        const next = position < 0 ? -1 : order.findIndex(entry => positions.indexOf(String(entry.id)) > position);
        order.splice(next < 0 ? order.length : next, 0, { type: "option", id: group.id });
      }
      optionGroups.push(group);
    }
    projected.controlOrder = order;
    projected.componentTypes = { ...types, ...Object.fromEntries([...missing.keys()].map(id => [id, "OptionChooserComponent"])) };
  }
  if (source) Object.assign(projected, restoreReferences(projected, source, optionGroups.filter(include)));
  if (form.fingerprint && canonicalizeJson(form) !== canonicalizeJson(projected)) {
    delete projected.fingerprint;
    projected.fingerprint = createHash("sha256").update(canonicalizeJson(projected)).digest("hex").slice(0, 16);
  }
  return projected;
}
