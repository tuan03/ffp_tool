interface GallerySource {
  readonly id?: string;
  readonly url?: string;
}

/** Evidence is keyed by the viewed image, never by its position in the final gallery. */
export function collectGalleryOverlays(
  analysis: unknown,
  images: readonly GallerySource[],
): Record<string, unknown> {
  if (!analysis || typeof analysis !== "object" || !("evidence" in analysis) || !Array.isArray(analysis.evidence)) return {};
  const urls = new Map(images.map((image, index) => [image.id || `image-${index + 1}`, image.url?.trim()]));
  const byUrl: Record<string, unknown> = {};
  for (const entry of analysis.evidence as unknown[]) {
    if (!entry || typeof entry !== "object" || !("imageId" in entry) || typeof entry.imageId !== "string"
      || !("overlays" in entry)) continue;
    const url = urls.get(entry.imageId);
    const plan = entry.overlays;
    if (!url || !plan || typeof plan !== "object" || !("tiled" in plan) || !("regions" in plan)) continue;
    if (plan.tiled === true || (Array.isArray(plan.regions) && plan.regions.length)) byUrl[url] = plan;
  }
  return byUrl;
}
