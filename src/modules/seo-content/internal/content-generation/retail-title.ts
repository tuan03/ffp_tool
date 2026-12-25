import { ensureProductIdentityInTitle, hasProductIdentityInTitle } from "../store-profiles/product-title-identity";
import type { StoreProductTitleIdentity } from "../store-profiles/types";
import { hasUnsupportedOccasion } from "../conflict-control/product-attribute-evidence";
import { fitProductTitle } from "./content-fitters";

export const RETAIL_TITLE_GUIDANCE = "Write product and SEO titles as retail names. Keep productSeoTitle distinct from productTitle (Shopify clears seo.title when identical to product.title). Lead with a distinctive, evidence-supported search phrase when it reads naturally. Name the sold product once, using an applicable catalog term. Distinguish the design with a concise detail. Use a dash only between independent phrases. Avoid image captions, strings of product synonyms, and claims inferred from a search keyword.";

function words(value: string): string[] {
  return value.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function wordForms(word: string): string[] {
  return [word, word.replace(/s$/, ""), word.replace(/(ch|sh|x|z)es$/, "$1"),
    word.replace(/ies$/, "y"), word.replace(/men$/, "man")];
}

function withoutIdentitySuffix(value: string, terms: readonly string[]): string {
  for (const term of terms) {
    if (value.toLowerCase() === term.toLowerCase()) return "";
    if (value.toLowerCase().endsWith(" " + term.toLowerCase())) return value.slice(0, -term.length).trimEnd();
  }
  return value;
}

export function fitRetailDraft(input: {
  readonly title: string;
  readonly alternate?: string;
  readonly identity: StoreProductTitleIdentity;
  readonly physicalType: string;
  readonly artwork: string;
  readonly occasions: readonly string[];
  readonly primary?: string;
  readonly maxLength: number;
}): string | undefined {
  const { identity, maxLength, occasions } = input;
  const types = [...identity.acceptedTerms, input.physicalType.split(/\s+with\s+/i)[0]].sort((a, b) => b.length - a.length);
  const genericWords = new Set(words([...types, ...occasions, "a an the and with of in on for print design illustration scene"].join(" ")));
  const evidence = new Set(words(input.artwork).flatMap(wordForms));
  const isDesignWord = (word: string) => !genericWords.has(word) && wordForms(word).some(form => evidence.has(form));
  const hasDesign = (value: string) => words(value).some(isDesignWord);
  const primary = words(input.primary ?? "").join(" ");
  const primaryIsGrounded = Boolean(primary) && words(primary).every(word => genericWords.has(word) || isDesignWord(word));

  function designClause(clause: string): string {
    if (!hasProductIdentityInTitle(clause, identity)) return clause;
    const detail = withoutIdentitySuffix(clause, types);
    if (!hasProductIdentityInTitle(detail, identity)) return detail;
    return clause.split(/\s+(?:with|featuring)\s+/i)[1] ?? "";
  }

  function fitDraft(raw: string): string | undefined {
    const clauses = raw.replace(/\s*[|–—-]\s*(?:shop online|quality & style|buy now|shop now)\s*$/i, "")
      .split(/\s*[|–—]\s*|\s+-\s+/).map(part => part.trim()).filter(Boolean);
    if (!clauses.length) return undefined;
    // Only move a whole clause. Reordering words inside a name can change its meaning.
    const primaryClause = primaryIsGrounded ? clauses.findIndex(clause =>
      (words(clause).join(" ") + " ").startsWith(primary + " ") && hasDesign(clause) && hasProductIdentityInTitle(clause, identity)) : -1;
    const [first] = clauses.splice(primaryClause >= 0 ? primaryClause : 0, 1);
    let lead = first;
    const prefix = withoutIdentitySuffix(lead, types);
    if (hasProductIdentityInTitle(prefix, identity)) lead = prefix;
    const leadWords = new Set(words(lead));
    const details = hasProductIdentityInTitle(lead, identity) ? clauses.map(designClause)
      .filter(detail => words(detail).some(word => !leadWords.has(word) && isDesignWord(word))) : clauses;
    const complete = [lead, ...details].join(" – ");
    if (!hasDesign(complete) || hasUnsupportedOccasion(complete, occasions)) return undefined;
    const chosen = complete.length > maxLength && hasDesign(lead) && hasProductIdentityInTitle(lead, identity) ? lead : complete;
    const bounded = fitProductTitle(chosen, maxLength).replace(/(?:\s+(?:with|and|of|a|an|the|in|on)|\s*[-–—|,])+$/gi, "");
    const fitted = ensureProductIdentityInTitle(bounded, identity, maxLength);
    return hasDesign(fitted) ? fitted : undefined;
  }

  const draft = fitDraft(input.title);
  if (draft) return draft;
  return input.alternate ? fitDraft(input.alternate) : undefined;
}
