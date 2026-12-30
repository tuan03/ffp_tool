import type { ProductCustomization } from "../../src/modules/customization-normalizer";

import { normalizeProfileForm } from "./profile-form";
import { NOTEBOOK_KEY } from "./store-presets";

export function hasUnsupportedNotebookPricing(form: unknown): boolean {
  if (typeof form !== "object" || !form) return false;
  try {
    projectNotebookForm(form as ProductCustomization);
    return false;
  } catch (error) {
    if (error instanceof Error && error.message === "PROFILE_PERSONALIZATION_CONFLICT") return true;
    throw error;
  }
}

export function projectNotebookForm(source: ProductCustomization | null): ProductCustomization | null {
  return normalizeProfileForm(source, { profileKey: NOTEBOOK_KEY });
}
