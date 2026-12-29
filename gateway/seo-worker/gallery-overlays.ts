import * as z from "zod/v4";

import { SeoWorkerError } from "./protocol";

const coordinate = z.number().int().min(0).max(1000);
const overlayRegion = z.object({
  shape: z.enum(["rectangle", "ellipse"]),
  left: coordinate,
  top: coordinate,
  right: coordinate,
  bottom: coordinate,
}).strict().refine(box => box.left < box.right && box.top < box.bottom, "Use ordered overlay bounds");

export const galleryOverlaySchema = z.object({
  tiled: z.boolean(),
  regions: z.array(overlayRegion).max(16),
}).strict().describe("Seller logos and watermark overlays on this photo. Bounds use 0–1000 per axis from top left.");

const galleryEvidence = z.array(z.object({ imageId: z.string(), overlays: galleryOverlaySchema }));

export function requireGalleryChecks(snapshot: unknown, evidence: unknown, imageIds: readonly string[]): void {
  if (!snapshot || typeof snapshot !== "object" || !("crawlerGalleryOverlayVersion" in snapshot)
    || snapshot.crawlerGalleryOverlayVersion !== 1) return;
  const checked = galleryEvidence.safeParse(evidence);
  if (!checked.success || checked.data.length !== imageIds.length
    || imageIds.some(id => checked.data.filter(entry => entry.imageId === id).length !== 1)) {
    throw new SeoWorkerError("GALLERY_CHECK_REQUIRED");
  }
}
