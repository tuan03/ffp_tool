export function testSearchIntents(primaryTag: string, imageIds: string[]) {
  return [primaryTag, ...Array.from({ length: 8 }, (_, index) => `${primaryTag} ${index + 1}`)].map(tag => ({
    tag, intent: "theme" as const, imageIds, reason: "Fixture for an image-grounded search intent",
  }));
}
