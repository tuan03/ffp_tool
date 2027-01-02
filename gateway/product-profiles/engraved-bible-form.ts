import type { CustomizationOptionGroup, ProductCustomization } from "../../src/modules/customization-normalizer";

import { isColorGroup, projectFormColors } from "./color-form";
import { projectStoreForm } from "./store-form";

const BACK_NOTE = "Only applicable when Front & Back is selected.";
const BACK = /\b(?:back|rear|reverse)\b/i;
const FRONT = /\bfront\b/i;
const NO_ENGRAVING = /\b(?:(?:no|without)\s+engrav(?:ing|ed|e)|unengraved|non[- ]engraved)\b/i;
const BOTH_SIDES = /\bboth\s+sides?\b/i;
const EXTRA = /\b(?:font|design|style|size|gift|box|material|foil|bookmark|monogram)\b/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export function isSideSelector(group: unknown): boolean {
  if (!isRecord(group) || isColorGroup(group)) return false;
  const label = String(group.label ?? "").replace(/[_-]/g, " ").trim();
  const labels = records(group.options).map(option => String(option.label ?? ""));
  if (EXTRA.test(label) || labels.some(value => EXTRA.test(value))) return false;
  if (BACK.test(label) && /\b(?:engrav\w*|personaliz\w*|customiz\w*)\b/i.test(label)
    && labels.some(value => /^yes\b/i.test(value)) && labels.some(value => /^no\b/i.test(value))) return true;
  if (/^where (?:do|would) you (?:want|like) to (?:custom(?:ize)?|personalize|engrave)\b/i.test(label)
    || /\b(?:engraving|personalization|customization|printing) (?:sides?|location|position)\b/i.test(label)) return true;
  return labels.some(value => FRONT.test(value) && !BACK.test(value))
    && labels.some(value => (FRONT.test(value) && BACK.test(value)) || BOTH_SIDES.test(value))
    && labels.every(value => FRONT.test(value) || BACK.test(value) || BOTH_SIDES.test(value) || /^(?:none|no engraving)$/i.test(value));
}

function paidGroups(form: ProductCustomization): Record<string, unknown>[] {
  return [...records(form.pricing?.paidOptionGroups), ...records(form.pricingGroups)];
}

function hasExtraCharge(form: ProductCustomization, removed?: ReadonlySet<string>): boolean {
  const extra = (group: Record<string, unknown>) => !removed?.has(String(group.id)) && !isSideSelector(group);
  return paidGroups(form).some(extra)
    || records(form.optionGroups).some(group => extra(group) && records(group.options).some(choice =>
      Number(choice.cost) > 0 || (isRecord(choice.price) && Number(choice.price.amount) > 0)));
}

export function hasUnsupportedEngravingPricing(source: unknown): boolean {
  return isRecord(source) && hasExtraCharge(projectFormColors(source) ?? {});
}

/** Capture back-only branches before the Shopify selector and its display rules disappear. */
function backBranches(form: ProductCustomization): Set<unknown> {
  const sides = [...records(form.optionGroups), ...paidGroups(form)].filter(isSideSelector);
  const branches = new Set<unknown>();
  const shared = new Set<unknown>();
  for (const rule of records(form.conditionalRules)) {
    const matcher = isRecord(rule.matcher) ? rule.matcher : {};
    const side = sides.find(group => group.id && group.id === matcher.componentIdentifier);
    if (!side || !rule.dependentId) continue;
    const choices = Array.isArray(matcher.choiceIds) ? matcher.choiceIds : [matcher.optionId ?? matcher.optionIdentifier];
    const matched = records(side.options).filter(o => o.id && choices.includes(o.id));
    if (matched.length && matched.every(o => BACK.test(String(o.label)) || BOTH_SIDES.test(String(o.label))
      || (BACK.test(String(side.label)) && /^yes\b/i.test(String(o.label))))) branches.add(rule.dependentId);
    else shared.add(rule.dependentId);
  }
  for (const id of shared) branches.delete(id);
  return branches;
}

function projectColors(group: CustomizationOptionGroup): CustomizationOptionGroup {
  if (!isColorGroup(group)) return group;
  const options = group.options.filter(option => !NO_ENGRAVING.test(option.label));
  if (options.length === group.options.length) return group;
  const defaultOptionId = options.some(option => option.id === group.defaultOptionId) ? group.defaultOptionId : options[0]?.id;
  return { ...group, options, defaultOptionId };
}

// IDs such as "0" can occur in several unrelated groups. Scope exclusions to their color selector.
function colorRules(form: ProductCustomization, groups: readonly CustomizationOptionGroup[]): unknown {
  if (!Array.isArray(form.conditionalRules)) return form.conditionalRules;
  const changed = groups.filter((group, index) => group !== form.optionGroups?.[index]);
  return records(form.conditionalRules).flatMap(rule => {
    const matcher = isRecord(rule.matcher) ? rule.matcher : {};
    const group = changed.find(g => g.id === matcher.componentIdentifier);
    if (!group) return [rule];
    const valid = (id: unknown) => group.options.some(option => option.id === id);
    if (!Array.isArray(matcher.choiceIds)) return valid(matcher.optionId ?? matcher.optionIdentifier) ? [rule] : [];
    const choiceIds = matcher.choiceIds.filter(valid);
    return choiceIds.length ? [{ ...rule, matcher: { ...matcher, choiceIds } }] : [];
  });
}

export function projectEngravedBibleForm(source: ProductCustomization | null, removed?: ReadonlySet<string>): ProductCustomization | null {
  const form = projectFormColors(source);
  if (!form) return null;
  if (hasExtraCharge(form, removed)) throw new Error("NIV_ENGRAVING_OPTIONS_UNSUPPORTED");
  const branches = backBranches(form);
  const optionGroups = (form.optionGroups ?? []).map(projectColors);
  const textInputs = form.textInputs?.map(input => {
    const label = input.label ?? "";
    const isBack = (BACK.test(label) && !FRONT.test(label)) || branches.has(input.id)
      || (Array.isArray(input.ancestors) && input.ancestors.some(id => branches.has(id)));
    if (!isBack || (FRONT.test(label) && !BACK.test(label))) return input;
    const instructions = input.instructions?.includes(BACK_NOTE) ? input.instructions
      : [BACK_NOTE, input.instructions?.trim()].filter(Boolean).join(" ");
    return { ...input, instructions, required: false, minLength: 0 };
  });
  const projected = { ...form, textInputs, optionGroups, conditionalRules: colorRules(form, optionGroups) };
  return projectStoreForm(projected, group => removed?.has(group.id) || isSideSelector(group) || !group.options.length, removed);
}
