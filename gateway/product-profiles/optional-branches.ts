import type { ProductCustomization } from "../../src/modules/customization-normalizer";

type Entry = Record<string, unknown>;

function record(value: unknown): value is Entry {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function rows(value: unknown): Entry[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

function optOutIds(group: Entry): Set<unknown> {
  return new Set(rows(group.options).filter(choice =>
    /^(?:none|no|no thanks|no thank you|without|skip|not needed|not required|no back print)$/i.test(String(choice.label).trim())
    && choice.isAvailable !== false && !choice.outOfStock
    && Number(record(choice.price) ? choice.price.amount ?? 0 : choice.cost ?? 0) === 0
  ).map(choice => choice.id));
}

export function isOptionalExtra(group: Entry): boolean {
  return group.required !== true && optOutIds(group).size > 0;
}

function path(form: ProductCustomization, field: Entry): Set<unknown> {
  const parents = record(form.componentParent) ? form.componentParent : {};
  const ids = new Set<unknown>();
  let id = field.id;
  while (typeof id === "string" && !ids.has(id)) {
    ids.add(id);
    id = parents[id];
  }
  if (Array.isArray(field.ancestors)) for (const ancestor of field.ancestors) ids.add(ancestor);
  return ids;
}

// An upload may be mandatory inside an optional service. Only remove branches
// reachable exclusively through the extra, never inputs shared with the base offer.
export function optionalBranchIds(form: ProductCustomization, extras: readonly Entry[]): Set<string> {
  const removed = new Set<string>();
  if (!extras.length) return removed;
  const rules = rows(form.conditionalRules);
  const controls = [form.textInputs, form.imageInputs, form.optionGroups, form.colorGroups, form.fontGroups,
    form.pricing?.paidOptionGroups, form.pricingGroups, form.placements, form.surfaces].flatMap(rows);
  for (const group of extras) {
    const base = optOutIds(group);
    const choices = new Set(rows(group.options).map(choice => choice.id));
    for (const rule of rules) {
      const matcher = rule.matcher;
      if (!record(matcher) || matcher.componentIdentifier !== group.id) continue;
      if (matcher.matcherType !== "ChoiceMatcher" || !Array.isArray(matcher.choiceIds) || !matcher.choiceIds.length
        || matcher.choiceIds.some(id => base.has(id) || !choices.has(id)) || typeof rule.dependentId !== "string") {
        throw new Error("PROFILE_PERSONALIZATION_CONFLICT");
      }
      removed.add(rule.dependentId);
    }
  }
  if (!removed.size) return removed;
  const fields = controls.map(field => ({ field, ids: path(form, field) }));
  let changed = true;
  while (changed) {
    const count = removed.size;
    for (const { field, ids } of fields) {
      if (typeof field.id === "string" && [...ids].some(id => removed.has(String(id)))) removed.add(field.id);
    }
    for (const rule of rules) {
      if (record(rule.matcher) && removed.has(String(rule.matcher.componentIdentifier))
        && typeof rule.dependentId === "string") removed.add(rule.dependentId);
    }
    changed = removed.size > count;
  }
  for (const rule of rules) {
    if (!removed.has(String(rule.dependentId))) continue;
    const parent = record(rule.matcher) ? rule.matcher.componentIdentifier : undefined;
    if (!removed.has(String(parent)) && !extras.some(group => group.id === parent)) {
      throw new Error("PROFILE_PERSONALIZATION_CONFLICT");
    }
  }
  for (const field of controls) {
    if (!removed.has(String(field.id))) {
      if (removed.has(String(field.placementId)) || removed.has(String(field.surfaceId))) {
        throw new Error("PROFILE_PERSONALIZATION_CONFLICT");
      }
    } else if (typeof field.placementId === "string"
      && !controls.some(other => other.placementId === field.placementId && !removed.has(String(other.id)))) {
      removed.add(field.placementId);
    }
  }
  return removed;
}
