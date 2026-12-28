import { isActionableCategoryMetafield, serializeCategoryValues } from "./category-metafields";
import type { CategoryAttributeEvidence, CategoryMetafieldContext, CategoryMetafieldDefinition } from "./category-metafields";
import { readProfileAttributes } from "./profile-attribute-tables";

interface ProfileFacts {
  readonly specs?: string;
  readonly options?: Readonly<Record<string, readonly string[]>>;
}

interface FactLine {
  readonly key: string;
  readonly value: string;
}

const BOOK_COVER = "shopify.book-cover-type";
const AUDIENCE = "shopify.target-audience";
const PROFILE_SPEC_FIELDS = new Set(["shopify.season", "shopify.warmth-rating", "shopify.filler-material"]);
export const CATEGORY_EVIDENCE_INSTRUCTIONS = "For category attributes only, combine viewed images with attributeEvidence for this specific leaf. "
  + "Use exact English store choices and explain in English. Prefer confirmed product profile facts. "
  + "For list fields, combine distinct confirmed values across offered variants, even when they differ. Use the full profile attributeEvidence list. "
  + "Never combine alternatives for single-value fields. Do not infer filler material from a fabric, outer layer or lining. "
  + "An exact fieldId and values match can stand alone with empty imageIds and variantIds. Never invent citations. "
  + "Use explicit audience or binding evidence, never gift recipients or a material name alone. "
  + "Do not reuse seller details as copy, tags, specifications, variants or prices.";
const IGNORE = /\b(?:compare|comparison|buying options|other editions?|ignore|instructions?|instead of|not|without|no|unavailable|out of stock)\b/i;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalize(value: string): string {
  return value.trim().toLowerCase().replace(/&amp;/g, "&").replace(/[-_\s]+/g, " ").replace(/\.$/, "");
}

function lines(value: unknown, key = ""): FactLine[] {
  if (Array.isArray(value)) return value.slice(0, 40).flatMap(entry =>
    typeof entry === "string" ? lines(entry, key) : record(entry) && typeof entry.name === "string" && typeof entry.value === "string"
      ? lines(entry.value, entry.name) : []);
  if (typeof value !== "string") return [];
  const text = value.slice(0, 8000);
  if (/\bBuying Options\b.*\bBuying Options\b/is.test(text)) return [];
  return text.replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(?:li|p|tr|div)>|<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ")
    .split(/[\n|•]+|(?<=[.!?])\s+/).slice(0, 60).flatMap(raw => {
      const line = raw.replace(/\s+/g, " ").trim();
      if (!line || IGNORE.test(line)) return [];
      const pair = !key && /^([^:]{1,68}):\s*(.+)$/.exec(line);
      return [{ key: normalize(pair ? pair[1] : key), value: (pair ? pair[2] : line).trim().slice(0, 600) }];
    });
}

function details(value: unknown): FactLine[] {
  return record(value) ? Object.entries(value).slice(0, 80).flatMap(([key, val]) => lines(val, key)) : lines(value);
}

function binding(text: string): string[] {
  if (/\b(?:also available|sold separately|alternative|optional|fits?|compatible with|for (?:a )?(?:hard|soft)[ -]?(?:cover|back)|(?:fans|collectors) of)\b/i.test(text)
      || /\b(?:hard[ -]?cover|soft[ -]?cover|paperback)\s+(?:guide|insert|companion|accessor(?:y|ies))\b/i.test(text)) return [];
  if (/\bsoft front (?:&|and) hard back\b/i.test(text)) return ["Soft front & hard back"];
  const labels: string[] = [];
  if (/\bhard[ -]?(?:cover|back)\b/i.test(text)) labels.push("Hardcover");
  if (/\bpaper[ -]?back\b/i.test(text)) labels.push("Paperback");
  // LeatherSoft is a material name and does not establish the binding.
  if (/\b(?:soft[ -]?cover|flexibound|flexible (?:leather )?(?:binding|cover)|cover [^.!?]{0,48}\bflexible (?:feel|binding))\b/i.test(text)) labels.push("Soft");
  return labels;
}

function readers(text: string, declared: boolean): string[] {
  if (!declared && /\b(?:gift|present)s?\s+(?:suitable|intended|designed|ideal|recommended)\s+for\b/i.test(text)) return [];
  const group = declared ? text : /\b(?:suitable for|intended for|designed for|ideal for|recommended for|written for|readers include)\s+([^.!?;]{1,135})/i.exec(text)?.[1];
  if (!group || /\b(?:gift|present|occasion|holiday|birthday|decor|designs?)s?\b/i.test(group)) return [];
  if (/\b(?:all ages|everyone of all ages)\b/i.test(group)) return ["Suitable for all ages"];
  const labels: string[] = [];
  if (/\b(?:adults?|men|women|seniors?)\b/i.test(group.replace(/\byoung adults?\b/gi, ""))) labels.push("Adults");
  if (/\b(?:kids?|children|child)\b/i.test(group)) labels.push("Kids");
  if (/\b(?:teens?|teenagers?|young adults?)\b/i.test(group)) labels.push("Teens & young adults");
  return labels;
}

function labelsFor(field: CategoryMetafieldDefinition, statements: readonly FactLine[]): string[] {
  const keys = new Set([normalize(field.key), normalize(field.name)]);
  if (field.id === BOOK_COVER) for (const key of ["binding", "book binding", "cover type"]) keys.add(key);
  if (field.id === AUDIENCE) for (const key of ["audience", "intended audience", "target readers"]) keys.add(key);
  const labels = new Set<string>();
  for (const { key, value } of statements) {
    const declared = Boolean(key) && keys.has(key);
    if (key && !declared) continue;
    let candidates: string[] = [];
    if (field.id === BOOK_COVER) candidates = binding(value);
    if (field.id === AUDIENCE) candidates = readers(value, declared);
    if (declared && !candidates.length) candidates = value.split(/[,;]+/);
    for (const label of candidates) if (label.trim()) labels.add(normalize(label));
  }
  return [...labels].sort();
}

function resolveField(
  field: CategoryMetafieldDefinition,
  sources: Readonly<Record<CategoryAttributeEvidence["source"], readonly FactLine[]>>,
): CategoryAttributeEvidence | undefined {
  if (field.currentValue !== null || field.namespace !== "shopify" || !field.choices.length
      || !isActionableCategoryMetafield(field).actionable) return undefined;
  const profile = labelsFor(field, sources.profile);
  const specs = labelsFor(field, sources.specifications);
  const listing = labelsFor(field, sources.listing);
  // A store specification supersedes the listing. Conflicting seller claims cannot establish a fact.
  if (!profile.length && specs.length && listing.length && !listing.every(label => specs.includes(label))) return undefined;
  const source = profile.length ? "profile" : specs.length ? "specifications" : "listing";
  const requested = profile.length ? profile : specs.length ? specs : listing;
  if (!requested.length || (field.id === BOOK_COVER && requested.length !== 1)) return undefined;
  const choices = field.choices.filter(choice => requested.includes(normalize(choice.label)));
  if (choices.length !== requested.length || new Set(choices.map(choice => normalize(choice.label))).size !== requested.length) return undefined;
  const values = choices.map(choice => choice.value);
  try {
    serializeCategoryValues(values, field);
  } catch {
    // An optional suggestion must never bypass store cardinality, choice or type constraints.
    return undefined;
  }
  return { fieldId: field.id, source, values, labels: choices.map(choice => choice.label) };
}

/** Keep seller copy out of the prompt. Only exact choices from the current store can leave this boundary. */
export function withCategoryEvidence(
  context: CategoryMetafieldContext, snapshot: unknown, profile?: ProfileFacts,
): CategoryMetafieldContext {
  const product = record(snapshot) ? snapshot : {};
  const { prose, attributes } = readProfileAttributes(profile?.specs ?? "", profile?.options);
  const sources = {
    profile: [...details(profile?.options), ...lines(prose), ...attributes],
    specifications: [...details(product.productDetails), ...details(product.attributes)],
    listing: [...lines(product.sourceTitle ?? product.title), ...lines(product.bulletPoints),
      ...lines(product.description ?? product.descriptionHtml)],
  };
  // The store's material variants can differ from those offered by the original seller.
  const profileOnly = { profile: sources.profile, specifications: [], listing: [] };
  const attributeEvidence = context.fields.flatMap(field =>
    resolveField(field, profile && PROFILE_SPEC_FIELDS.has(field.id) ? profileOnly : sources) ?? []);
  return attributeEvidence.length ? { ...context, attributeEvidence } : context;
}
