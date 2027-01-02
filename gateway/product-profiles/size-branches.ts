import type { ProductCustomization } from "../../src/modules/customization-normalizer";

type Component = Record<string, unknown>;

function record(value: unknown): value is Component {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function rows(value: unknown): Component[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

function pathOf(form: ProductCustomization, field: Component): Set<unknown> {
  const path = new Set<unknown>();
  const parents = record(form.componentParent) ? form.componentParent : {};
  let id = field.id;
  while (typeof id === "string" && !path.has(id)) {
    path.add(id);
    id = parents[id];
  }
  if (Array.isArray(field.ancestors)) for (const parent of field.ancestors) path.add(parent);
  return path;
}

function cleanLabel(value: unknown): string {
  return String(value ?? "").replace(/\s+for\s+\d+(?:\.\d+)?\s*[x×]\s*\d+(?:\.\d+)?\s*(?:in(?:ches)?|cm|")?(?:\s+mat)?$/i, "").trim();
}

function selectors(form: ProductCustomization): Component[] {
  return [...rows(form.pricing?.paidOptionGroups), ...rows(form.pricingGroups), ...rows(form.optionGroups)];
}

export function hasMixedMatMaterials(form: unknown): boolean {
  if (!record(form)) return false;
  return selectors(form).some(group => {
    if (!/\bmaterials?\b/i.test(String(group.label))) return false;
    const names = rows(group.options).filter(o => o.isAvailable !== false && !o.outOfStock).map(o => String(o.label));
    return names.some(name => /\bcoir\b/i.test(name))
      && names.some(name => !/\bcoir\b/i.test(name) && /\b(?:standard|regular|premium|polyester|microfiber)\b/i.test(name));
  });
}

function sizeGroups(form: ProductCustomization): Component[] {
  return selectors(form).filter(group => typeof group.id === "string" && /\b(?:sizes?|dimensions?)\b/i.test(String(group.label)));
}

function fields(form: ProductCustomization) {
  return (["textInputs", "imageInputs", "optionGroups", "fontGroups", "colorGroups"] as const)
    .flatMap(kind => rows(form[kind]).map(field => ({ kind, field, path: pathOf(form, field) })));
}

export function describeSizeBranches(form: ProductCustomization | null) {
  return describeBranches(form, true).map(({ choices, ...branch }) => ({ ...branch, sizes: choices }));
}

export function describeOptionBranches(form: ProductCustomization | null) {
  return describeBranches(form, false);
}

function describeBranches(form: ProductCustomization | null, sizesOnly: boolean) {
  if (!form || !rows(form.conditionalRules).length) return [];
  const controls = fields(form);
  for (const field of selectors(form)) {
    if (!controls.some(control => control.field.id === field.id)) {
      controls.push({ kind: "optionGroups", field, path: pathOf(form, field) });
    }
  }
  const sizes = new Set(sizeGroups(form).map(group => group.id));
  const groups = selectors(form).filter(group => sizes.has(group.id) === sizesOnly);
  return groups.flatMap(group => rows(form.conditionalRules).flatMap(rule => {
    const matcher = rule.matcher;
    if (!record(matcher) || matcher.componentIdentifier !== group.id || !Array.isArray(matcher.choiceIds)) return [];
    const ids = new Set(matcher.choiceIds);
    const controlsInBranch = controls.filter(control => control.path.has(rule.dependentId));
    if (!controlsInBranch.length) return [];
    return [{
      selectorId: String(group.id), label: String(group.label),
      choices: rows(group.options).filter(o => ids.has(o.id) && o.isAvailable !== false && !o.outOfStock).map(o => String(o.label)),
      controls: controlsInBranch.map(({ field }) => ({
        id: String(field.id), label: String(field.label), required: !!field.required,
        maxLength: field.maxLength, choices: rows(field.options).map(o => o.label).filter(Boolean),
      })),
    }];
  }));
}

function conflict(): never {
  throw new Error("PROFILE_PERSONALIZATION_CONFLICT");
}

// Compare complete sets for each individual size. Bundle choices can enable
// several copies at once and must never become the representative branch.
export function projectReviewedSizes(
  form: ProductCustomization, removed: ReadonlySet<string>, physical: ReadonlySet<string>,
): ProductCustomization {
  const controls = fields(form).filter(({ field }) => !removed.has(String(field.id)));
  const rules = rows(form.conditionalRules);
  const discard = new Set<unknown>();
  const consumed = new Set<Component>();
  const normalized = new Set<unknown>();
  for (const group of selectors(form)) {
    if (!physical.has(String(group.id))) continue;
    const gates = rules.filter(rule => record(rule.matcher) && rule.matcher.componentIdentifier === group.id);
    if (!gates.length) continue;
    const options = rows(group.options).filter(o => o.isAvailable !== false && !o.outOfStock && !/\bsold out\b/i.test(String(o.label)));
    const singles = options.filter(o => !/\d.*\+.*\d+\s*[x×]/i.test(String(o.label)));
    if (!singles.length || singles.some(o => typeof o.id !== "string")) conflict();
    const branches = singles.map(() => new Map<string, unknown>());
    for (const { field, kind, path } of controls) {
      const matches = gates.filter(rule => path.has(rule.dependentId));
      if (!matches.length) continue;
      const matcher = matches[0].matcher;
      if (matches.length !== 1 || !record(matcher) || matcher.matcherType !== "ChoiceMatcher"
        || !Array.isArray(matcher.choiceIds) || normalized.has(field.id) || !field.id) conflict();
      const choices = new Set(matcher.choiceIds);
      const dependencies = rules.filter(rule => !gates.includes(rule) && path.has(rule.dependentId));
      const key = JSON.stringify([kind, cleanLabel(field.label), field.required, field.minLength, field.maxLength,
        field.maxLines, field.regexChoice, field.inputMode, field.type, dependencies.map(rule => rule.matcher),
        rows(field.options).map(o => [o.label, o.family, o.name, o.value, o.isAvailable, o.outOfStock,
          record(o.thumbnailImage) ? o.thumbnailImage.url : null, Boolean(o.overlayImage)])]);
      if (!singles.some(o => choices.has(o.id))) conflict();
      singles.forEach((o, index) => {
        if (!choices.has(o.id)) return;
        if (branches[index].has(key)) conflict();
        branches[index].set(key, field.id);
      });
      normalized.add(field.id);
      if (!choices.has(singles[0].id)) discard.add(field.id);
    }
    const first = branches[0];
    if (branches.some(branch => branch.size !== first.size || [...first.keys()].some(key => !branch.has(key)))) conflict();
    for (const gate of gates) consumed.add(gate);
  }
  if (!consumed.size) return form;
  const retained = controls.filter(({ field }) => !discard.has(field.id));
  const retainedPlacements = new Set(retained.map(({ field }) => field.placementId));
  for (const { field } of controls) {
    if (discard.has(field.id) && field.placementId && !retainedPlacements.has(field.placementId)) discard.add(field.placementId);
  }
  const conditionalRules = rules.filter(rule => {
    if (consumed.has(rule)) return false;
    if (record(rule.matcher) && discard.has(rule.matcher.componentIdentifier)) conflict();
    return !discard.has(rule.dependentId) && !discard.has(rule.ownerComponentId);
  });
  const output: Component = { ...form, conditionalRules };
  for (const key of ["textInputs", "imageInputs", "optionGroups", "fontGroups", "colorGroups", "controlOrder", "placements"]) {
    const entries = form[key];
    if (Array.isArray(entries)) output[key] = entries.filter(entry => !record(entry) || !discard.has(entry.id))
      .map((entry: unknown) => record(entry) && normalized.has(entry.id) && typeof entry.label === "string"
        ? { ...entry, label: cleanLabel(entry.label) } : entry);
  }
  for (const key of ["componentTypes", "componentParent"]) {
    const map = form[key];
    if (record(map)) output[key] = Object.fromEntries(Object.entries(map).filter(([id, parent]) => !discard.has(id) && !discard.has(parent)));
  }
  return output;
}
