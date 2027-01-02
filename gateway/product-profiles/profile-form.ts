import type { CustomizationOptionGroup, ProductCustomization } from "../../src/modules/customization-normalizer";
import { withoutColorFee } from "../../src/shared/customization-color";

import { isColorGroup, projectFreeOptions } from "./color-form";
import { isSideSelector, projectEngravedBibleForm } from "./engraved-bible-form";
import { isOptionalExtra, optionalBranchIds } from "./optional-branches";
import { projectReviewedSizes } from "./size-branches";
import { BAG_KEY, COVER_KEY, isNotebookProfile, NIV_KEY, WALLET_KEY } from "./store-presets";
import { projectStoreForm } from "./store-form";

export interface OptionRole {
  readonly id: string;
  readonly role: "personalization" | "store_option" | "service";
}

export interface ProfileFormContext {
  readonly profileKey: string;
  readonly optionOrder?: readonly string[];
  readonly reviewedSizes?: boolean;
  readonly roles?: readonly OptionRole[];
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

function validGroup(value: unknown): value is CustomizationOptionGroup {
  return record(value) && typeof value.id === "string" && !!value.id.trim() && typeof value.label === "string"
    && Array.isArray(value.options) && !!value.options.length && value.options.every((option: unknown) =>
      record(option) && typeof option.id === "string" && !!option.id.trim() && typeof option.label === "string" && !!option.label.trim());
}

function axis(label: string): string {
  return withoutColorFee(label).toLowerCase().replace(/[_-]/g, " ").replace(/[?:*]/g, "").replace(/\s+/g, " ")
    .trim().replace(/^(?:please )?(?:(?:select|choose|pick) )?(?:a |the |your )?/, "");
}

// A product name or generic selector is not enough. Every choice must describe
// a physical format or bundle, including at least one standalone product.
function isFormatSelector(label: string, values: readonly string[]): boolean {
  if (!/^(?:(?:product|book|notebook|journal|bag|handbag|rug|blanket|mat)(?: (?:type|format|options?|style))?|type|format|options?)$/.test(label)) return false;
  const choices = values.filter(value => value !== "none");
  if (new Set(choices).size < 2) return false;
  const single = /^(?:only )?(?:(?:printed|spiral|bound|hardcover|softcover|leather|pu|vegan|lined|plain) )*(?:notebook|book|journal|handbag|bag|rug|mat|blanket)(?: only)?$/;
  const bundle = /^(?:(?:leather|full|gift|pen|notebook|book|journal|handbag|bag|rug|mat|blanket) )+(?:set|bundle)$|^(?:notebook|book|journal|handbag|bag) (?:\+|with|and) (?:pen|wallet)(?: set)?$/;
  return choices.some(value => single.test(value))
    && choices.every(value => single.test(value) || bundle.test(value));
}

function classify(group: Record<string, unknown>, profile: ProfileFormContext): OptionRole["role"] | "unknown" | "conflict" | "side" {
  const label = axis(String(group.label ?? ""));
  const values = records(group.options).map(option => axis(String(option.label ?? "")));
  if (profile.profileKey === NIV_KEY && isSideSelector(group)) return "side";
  if (isColorGroup(group)) return "personalization";
  if (profile.profileKey !== NIV_KEY && isOptionalExtra(group) && /\b(?:back|reverse)\s+(?:side\s+)?(?:design|print|printing)\b/.test(label)) return "service";
  if (/^(?:item |product )?dimensions? l\s*[x×]\s*w$/.test(label)
    || (/\b(?:thickness|gsm|weight)\b/.test(label) && values.every(value => /\d\s*gsm\b/.test(value)))) return "store_option";
  if (/^(?:priority production|do you want your images processed in high definition)$/.test(label)) return "service";
  if (label === "image beautification options") {
    const raw = records(group.options).some(choice =>
      /^raw image(?:\s*[-–—:]\s*i confirm (?:the|my) image is clear[.!]?)?$/i.test(String(choice.label).trim())
      && choice.isAvailable !== false && !choice.outOfStock
      && Number(record(choice.price) ? choice.price.amount : choice.cost) === 0);
    return raw ? "service" : "conflict";
  }
  if (profile.profileKey === NIV_KEY && values.some(value => /\bfront\b.*\bback\b/.test(value))) return "conflict";
  if (/\b(?:gift wrap(?:ping)?|(?:greeting|gift) cards?|rush (?:order|delivery|shipping)|expedited? (?:delivery|shipping)|quantity)\b/.test(label)) return "service";
  if (/\b(?:foil|upgrade|additional charge|gift box|full colou?r|colou?r print|colou?ring book)\b/.test(label)
    || /\bcolou?rs?\b/.test(label)) return "conflict";
  if (/\b(?:font|letter|text|monogram|image|photo|picture|name|print|design)\s+size\b/.test(label)) return "personalization";
  if (profile.optionOrder?.some(option => axis(option) === label)) return "store_option";
  if (/\b(?:sizes?|dimensions?|packs?(?: \d+)?|materials?|fabric|leather type|number of items?|item count)$/.test(label)
    || (profile.profileKey.startsWith("chillgen_") && /\b(?:shape|backing|thickness|pile|set)$/.test(label))
    || /^(?:book|notebook) set(?: options?)?$|^print(?:ing)? sides?$/.test(label)) return "store_option";
  if (isFormatSelector(label, values)) return "store_option";
  if (isNotebookProfile(profile.profileKey) && values.some(value => /\b(?:only (?:note)?book|(?:note)?book only)\b/.test(value))
    && values.some(value => /\bpen\b/.test(value) && !/\bno pen\b/.test(value))) return "store_option";
  if (profile.profileKey === COVER_KEY && /\b(?:straps?|note ?books?)\b/.test(label)) return "store_option";
  if ([BAG_KEY, WALLET_KEY].includes(profile.profileKey) && /\bwallet\b/.test(label)
    && !/\b(?:name|text|font|design)\b/.test(label)) return "store_option";
  if (/\b(?:fonts?|designs?|artwork|monograms?|patterns?|names?|titles?|members?|people|pets?|photos?|images?|text|initials?|styles?)\b/.test(label)) return "personalization";
  return "unknown";
}

function charged(group: Record<string, unknown>): boolean {
  return records(group.options).some(choice => Number(choice.cost) > 0 || (record(choice.price) && Number(choice.price.amount) > 0));
}

function paidGroups(form: ProductCustomization): Record<string, unknown>[] {
  return [...records(form.pricing?.paidOptionGroups), ...records(form.pricingGroups), ...records(form.optionGroups).filter(charged)];
}

export function profileOptionEvidence(form: ProductCustomization | null, profile: ProfileFormContext = { profileKey: "" }): {
  personal: CustomizationOptionGroup[]; unresolved: CustomizationOptionGroup[];
  optionalExtras: CustomizationOptionGroup[];
} {
  const personal: CustomizationOptionGroup[] = [];
  const unresolved: CustomizationOptionGroup[] = [];
  const optionalExtras: CustomizationOptionGroup[] = [];
  if (!form) return { personal, unresolved, optionalExtras };
  const seen = new Set<string>();
  for (const group of [...paidGroups(form), ...records(form.optionGroups)]) {
    if (!validGroup(group) || seen.has(group.id)) continue;
    seen.add(group.id);
    const role = classify(group, profile);
    if (role === "unknown") unresolved.push(group);
    if (role === "personalization" && !isColorGroup(group) && isOptionalExtra(group)) optionalExtras.push(group);
    if (role === "personalization" && !form.optionGroups?.some(current => current.id === group.id)) personal.push(group);
  }
  return { personal, unresolved, optionalExtras };
}

// Some Amazon color labels include a size available only from that seller.
function cleanColor(group: CustomizationOptionGroup): CustomizationOptionGroup {
  if (!isColorGroup(group)) return group;
  const options = group.options.map(choice => ({ ...choice, label: choice.label.replace(
    /\s*\((?:(?:small|medium|large|x+[- ]?large|[sml]|x+l)\s*:\s*)?[\d.]+\s*(?:["″]|in(?:ch)?)?\s*[x×]\s*[\d.]+\s*(?:["″]|in(?:ch)?)?\s*\)$/i, "").trim() || choice.label }));
  return { ...group, options };
}

function assertIndependentControls(form: ProductCustomization, removed: ReadonlySet<string>, profileKey: string): void {
  if (!removed.size) return;
  const parents = record(form.componentParent) ? form.componentParent : {};
  const dependent = new Set(removed);
  for (const rule of records(form.conditionalRules)) {
    if (record(rule.matcher) && removed.has(String(rule.matcher.componentIdentifier)) && typeof rule.dependentId === "string") {
      dependent.add(rule.dependentId);
    }
  }
  for (const field of [...records(form.textInputs), ...records(form.imageInputs), ...records(form.fontGroups),
    ...records(form.colorGroups), ...records(form.optionGroups)]) {
    // Notebook colors are available across all sizes and packs in the store.
    if (removed.has(String(field.id)) || (isNotebookProfile(profileKey) && isColorGroup(field))) continue;
    const path = new Set<string>();
    let id = field.id;
    while (typeof id === "string" && !path.has(id)) {
      path.add(id);
      id = parents[id];
    }
    if (Array.isArray(field.ancestors)) for (const ancestor of field.ancestors) path.add(String(ancestor));
    if ([...path].some(component => dependent.has(component))) throw new Error("PROFILE_PERSONALIZATION_CONFLICT");
  }
}

export function normalizeProfileForm(form: ProductCustomization | null, profile: ProfileFormContext): ProductCustomization | null {
  if (!form) return null;
  const conflict = profile.profileKey === NIV_KEY ? "NIV_ENGRAVING_OPTIONS_UNSUPPORTED" : "PROFILE_PERSONALIZATION_CONFLICT";
  const removed = new Set<string>();
  const restored = new Set<string>();
  const paid = new Set(paidGroups(form));
  const selectors = new Set([...paid, ...records(form.optionGroups)]);
  const extras: Record<string, unknown>[] = [];
  const physical = new Set<string>();
  for (const group of selectors) {
    const id = String(group.id ?? "");
    let role = classify(group, profile);
    if (role === "side") continue;
    if (validGroup(group)) {
      const matches = profile.roles?.filter(candidate => candidate.id === id);
      if (matches?.length === 1 && (role === "unknown" || (role === "personalization"
        && !isColorGroup(group) && isOptionalExtra(group) && matches[0].role === "service"))) role = matches[0].role;
      if (role === "service" && isOptionalExtra(group)) extras.push(group);
    }
    if (role === "store_option" || role === "service") {
      if (id) removed.add(id);
      if (id && role === "store_option") physical.add(id);
    } else if (paid.has(group)) {
      if (role !== "personalization" || !validGroup(group)
        || (isColorGroup(group) && form.pricing?.designSelection?.choiceGroupIds?.includes(id))) throw new Error(conflict);
      restored.add(id);
    }
  }
  const projected = projectFreeOptions({ form, include: (group): group is CustomizationOptionGroup =>
    validGroup(group) && (restored.has(group.id) || isColorGroup(group)) });
  if (!projected) return null;
  const excluded = optionalBranchIds(projected, extras);
  for (const id of excluded) removed.add(id);
  const resolved = profile.reviewedSizes ? projectReviewedSizes(projected, removed, physical) : projected;
  assertIndependentControls(resolved, removed, profile.profileKey);
  const prepared = { ...resolved, optionGroups: resolved.optionGroups?.map(cleanColor) };
  if (profile.profileKey === NIV_KEY) {
    // Keep side branches until back-only instructions have been derived.
    return projectEngravedBibleForm(prepared, removed);
  }
  return projectStoreForm(prepared, group => removed.has(group.id), excluded);
}
