interface EngravedBibleHints {
  readonly translation: "niv" | "other" | "conflicting" | "unknown";
  readonly personalization: boolean;
  readonly accessoryOnly: boolean;
  readonly printedBook: boolean;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 4000);
  return Array.isArray(value) ? value.filter(v => typeof v === "string").slice(0, 32).join(" ").slice(0, 4000) : "";
}

function translation(value: string): EngravedBibleHints["translation"] {
  const niv = /\b(?:NIV|New International Version)\b/i.test(value);
  const other = /\b(?:KJV|NKJV|ESV|NLT|NASB|NRSV|CSB|NIRV|King James Version|English Standard Version|New Living Translation|New American Standard Bible|Christian Standard Bible|New International Reader['’]?s Version)\b/i.test(value);
  return other ? (niv ? "conflicting" : "other") : (niv ? "niv" : "unknown");
}

function personalized(value: string): boolean {
  const positive = value.replace(/\b(?:no|without|not)\s+(?:engrav\w*|personalis\w*|personaliz\w*|custom\w*)\b/gi, "");
  return /\b(?:engrav(?:e|ed|ing|ings)|personali[zs]\w*|custom(?:ized)?|monogram\w*|embossed name)\b/i.test(positive);
}

function accessoryOnly(value: string): boolean {
  // "Personal Bible ... | Leather Bible Cover Engraved" describes the binding of the book.
  return /\b(?:bible|book)\s+(?:study\s+)?(?:covers?|cases?|sleeves?|bags?|notebooks?|journals?)\b/i.test(value)
    && !/\b(?:personal|journal(?:ing)?|large print|study)\s+bible\b(?!\s+(?:cover|case|bag|sleeve))/i.test(value);
}

/** Send classification signals only. Original listing text must not become SEO copy or instructions. */
export function engravedBibleHints(snapshot: unknown): EngravedBibleHints {
  const source = record(snapshot) ? snapshot : {};
  const title = text(source.sourceTitle) || text(source.title);
  const details = record(source.productDetails) ? Object.values(source.productDetails) : source.productDetails;
  // Amazon appends comparison tables for other editions to the long description.
  const facts = [title, text(details), text(source.bulletPoints)].join(" ");
  const edition = translation(facts);
  const description = text(source.description);
  const form = source.customizationAuditSource ?? source.customization;
  const hasNameInput = record(form) && Array.isArray(form.textInputs) && form.textInputs.some((field: unknown) =>
    record(field) && /\b(?:name|initials?|monogram|engraving|personalization)\b/i.test(text(field.label)));
  return {
    translation: edition === "unknown" ? translation(description) : edition,
    personalization: hasNameInput || personalized(facts) || personalized(description),
    accessoryOnly: accessoryOnly(title),
    printedBook: !accessoryOnly(title) && /\b(?:(?:personal|journal(?:ing)?|large print|study)\s+bible|red letter|large print|printed pages|NIV text)\b/i.test(facts),
  };
}

/** A profile match already establishes the physical product. Verify the specific translation independently. */
export function supportsEngravedBible(snapshot: unknown, analysis: unknown): boolean {
  const source = engravedBibleHints(snapshot);
  const visual = record(analysis) ? analysis : {};
  const typography = record(visual.typography) ? visual.typography : {};
  const visible = translation(text(typography.visibleTexts));
  if (source.accessoryOnly || accessoryOnly(text(visual.physicalProductIdentity))) return false;
  if ([source.translation, visible].some(value => value === "conflicting" || value === "other")) return false;
  if (source.translation !== "niv" && visible !== "niv") return false;
  const observations = Array.isArray(visual.evidence)
    ? visual.evidence.map((entry: unknown) => record(entry) ? text(entry.observation) : "").join(" ") : "";
  return source.personalization || Boolean(text(typography.customizationSampleTexts)) || personalized(observations);
}
