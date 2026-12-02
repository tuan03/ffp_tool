/** Source identities belong in metafields, not customer discovery tags. */
export function removeTechnicalProductTags(tags: readonly string[]): string[] {
  return tags.filter(tag => !/^(?:asin|ffp-source)\s*:/i.test(tag.trim()));
}
