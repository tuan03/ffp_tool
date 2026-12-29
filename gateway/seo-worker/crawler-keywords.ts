const SHOPPING_DESTINATION = /\b(?:amazon|etsy|walmart|walgreens|ebay|temu|aliexpress|costco|ikea|near me|nearby)\b/i;
const REGIONAL_SUFFIX = /\s(?:canada|uk|usa|united states|united kingdom|australia|nz|india|singapore|philippines|ireland|south africa)$/i;
const POOL_LIMIT = 50;

/** Interleave autocomplete results so one popular seed cannot crowd out the other designs. */
export function buildCrawlerKeywordResearch(
  seeds: readonly string[],
  suggestions: Readonly<Record<string, readonly string[]>>,
  isAllowed: (query: string) => boolean = () => true,
): { candidates: string[]; suggestionsBySeed: Record<string, string[]> } {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const groups = [...new Set(seeds)].map(seed => ({ seed, queries: [] as string[], raw: suggestions[seed] ?? [], index: 0 }));
  function add(value: string): string | undefined {
    const query = value.trim().replace(/\s+/g, " ");
    const key = query.toLowerCase();
    if (!query || query.length > 120 || seen.has(key) || !isAllowed(query)) return;
    seen.add(key);
    candidates.push(query);
    return query;
  }
  for (const seed of seeds) add(seed);
  while (candidates.length < POOL_LIMIT && groups.some(group => group.index < group.raw.length)) {
    for (const group of groups) {
      while (group.index < group.raw.length && candidates.length < POOL_LIMIT) {
        const value = group.raw[group.index++]?.trim();
        if (!value || SHOPPING_DESTINATION.test(value) || REGIONAL_SUFFIX.test(value)) continue;
        const query = add(value);
        if (!query) continue;
        group.queries.push(query);
        break;
      }
    }
  }
  return { candidates, suggestionsBySeed: Object.fromEntries(groups.map(group => [group.seed, group.queries])) };
}
