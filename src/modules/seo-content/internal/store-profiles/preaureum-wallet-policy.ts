import type { GeneratedFaqItem, SeoStoreProfile } from "../../types";
import { PREAUREUM_HANDBAG_PROFILE } from "./preaureum-handbag-profile";

const WALLET = /\b(?:wallets?|billfolds?|card[ -]?holders?|coin purses?)\b/i;
const HANDBAG = /\b(?:hand[ -]?bags?|bags?|satchels?|totes?|purses?|crossbody)\b/i;
const BUNDLE = /\b(?:(?:handbags?|bags?|satchels?|totes?|purses?)\s+(?:gift\s+)?(?:sets?|bundles?|duos?)|(?:two|2)[ -]?(?:pieces?|packs?)|(?:bundle|set) of (?:two|2))\b/i;
const INCLUSION_CLAIM = /\b(?:includ(?:e|es|ed|ing)|comes? with|sold together|bundled|sold as (?:a )?set)\b/i;
const NO_WALLET = /^(?:no(?:,\s*thank you|\s+thanks?)?|none|without (?:a |the |matching )?wallet|(?:hand)?bag only)$/i;
const ADD_WALLET = /^(?:yes(?:,\s*i want to)?|(?:add|with) (?:a |the |matching )?wallet|(?:hand)?bag (?:with|\+) (?:a |the |matching )?wallet)$/i;

const WALLET_FAQ: GeneratedFaqItem = Object.freeze({
  question: "Is the matching wallet included?",
  answer: "The base price covers the handbag. The matching wallet is available as an optional add-on.",
});

interface PreaureumWalletContext {
  readonly instructions: string;
  readonly allowedFaq?: GeneratedFaqItem;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function array(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export function isPreaureumHandbagProfile(profile: Pick<SeoStoreProfile, "profileId"> | undefined): boolean {
  return profile?.profileId === PREAUREUM_HANDBAG_PROFILE.profileId;
}

function mentionsWalletOrBundle(value: string): boolean {
  const text = value.normalize("NFKC");
  return WALLET.test(text) || BUNDLE.test(text);
}

export function preaureumHandbagIdentity(profile: SeoStoreProfile, identity: string): string {
  if (!isPreaureumHandbagProfile(profile) || !mentionsWalletOrBundle(identity)) return identity;
  const primary = identity.split(/\s+(?:shown |pictured )?(?:with|and|alongside|plus)\s+|[,;]/i)[0]?.trim() ?? "";
  if (HANDBAG.test(primary) && !mentionsWalletOrBundle(primary)) return primary;
  // A wallet-only observation is ambiguous. Don't invent a handbag from it.
  return HANDBAG.test(identity.replace(WALLET, "")) ? "handbag" : "unknown";
}

export function preaureumHandbagVisuals(profile: SeoStoreProfile, value: string): string {
  if (!isPreaureumHandbagProfile(profile)) return value;
  return value.split(/(?<=[.!?])\s+|\n+/u)
    .filter(observation => !mentionsWalletOrBundle(observation)).join(" ").trim();
}

function hasWalletChoices(values: readonly unknown[]): boolean {
  const labels = values.flatMap(value => typeof value === "string" ? [value.trim()] : []);
  return labels.some(label => NO_WALLET.test(label)) && labels.some(label => ADD_WALLET.test(label));
}

function hasConfirmedWalletAddOn(snapshot: unknown): boolean {
  const product = record(snapshot);
  const groups = array(record(record(product.customization).pricing).paidOptionGroups);
  if (groups.some(entry => {
    const group = record(entry);
    return typeof group.label === "string" && WALLET.test(group.label)
      && hasWalletChoices(array(group.options).map(record)
        .filter(choice => choice.isAvailable !== false).map(choice => choice.label));
  })) return true;

  const valuesByName = new Map<string, unknown[]>();
  for (const variant of array(product.variants).map(record)) {
    if (variant.availableForSale === false || variant.isAvailable === false) continue;
    const selections = [
      ...Object.entries(record(variant.options)),
      ...array(variant.selectedOptions).map(record).map(({ name, value }) => [name, value] as const),
    ];
    for (const [name, value] of selections) {
      if (typeof name !== "string" || !WALLET.test(name)) continue;
      const key = name.trim().toLowerCase();
      const values = valuesByName.get(key) ?? [];
      values.push(value);
      valuesByName.set(key, values);
    }
  }
  return [...valuesByName.values()].some(hasWalletChoices);
}

export function getPreaureumWalletContext(
  profile: SeoStoreProfile,
  originalSnapshot: unknown,
): PreaureumWalletContext | undefined {
  if (!isPreaureumHandbagProfile(profile)) return undefined;
  const hasWalletAddOn = hasConfirmedWalletAddOn(originalSnapshot);
  return {
    instructions: "The handbag is the product at the base price. A matching wallet is only an optional add-on. Identify, classify and write about the handbag itself. Keep wallet and bundle language out of titles, description, meta description, AEO summary, keywords and search-intent tags. A wallet may appear in alt text only as a pictured object. " +
      (hasWalletAddOn ? "Use allowedFaq verbatim if a wallet FAQ is useful." : "Omit any wallet FAQ because this item's wallet option could not be verified."),
    ...(hasWalletAddOn ? { allowedFaq: WALLET_FAQ } : {}),
  };
}

function findReferences(value: unknown, path: string): string[] {
  if (typeof value === "string") return mentionsWalletOrBundle(value) ? [path] : [];
  if (Array.isArray(value)) return value.flatMap((entry, index) => findReferences(entry, `${path}[${index}]`));
  return Object.entries(record(value)).flatMap(([name, entry]) => findReferences(entry, path ? `${path}.${name}` : name));
}

export function findPreaureumWalletReferences(
  profile: Pick<SeoStoreProfile, "profileId"> | undefined,
  fields: Readonly<Record<string, unknown>>,
): readonly string[] {
  return isPreaureumHandbagProfile(profile) ? findReferences(fields, "") : [];
}

export function findPreaureumWalletSubmissionViolations(
  policy: PreaureumWalletContext | undefined,
  submission: unknown,
): readonly string[] {
  if (!policy) return [];
  const { draft, alts, classification, tagging } = record(submission);
  const { aeo_faq: faqs, ...body } = record(draft);
  const fields = findReferences(body, "draft");
  let hasAllowedFaq = false;
  for (const [index, entry] of array(faqs).map(record).entries()) {
    const { question, answer } = entry;
    if (!findReferences({ question, answer }, "").length) continue;
    if (!hasAllowedFaq && question === policy.allowedFaq?.question && answer === policy.allowedFaq?.answer) {
      hasAllowedFaq = true;
    } else {
      fields.push(`draft.aeo_faq[${index}]`);
    }
  }
  for (const [imageId, alt] of Object.entries(record(alts))) {
    if (typeof alt === "string" && (BUNDLE.test(alt) || (WALLET.test(alt) && INCLUSION_CLAIM.test(alt)))) {
      fields.push(`alts.${imageId}`);
    }
  }
  const classificationFields = record(classification);
  fields.push(...findReferences({
    productType: classificationFields.productType,
    seoTagProfile: classificationFields.seoTagProfile,
    searchIntents: array(classificationFields.searchIntents).map(entry => record(entry).tag),
  }, "classification"));
  fields.push(...findReferences(array(record(tagging).searchIntents).map(entry => record(entry).tag), "tagging.searchIntents"));
  return fields;
}
