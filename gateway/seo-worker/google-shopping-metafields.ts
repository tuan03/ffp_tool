import type { CategoryMetafieldReview } from "./category-metafields";
import { googleProductCategory } from "./google-product-category";

export interface GoogleShoppingMetafieldWrite {
  readonly namespace: string;
  readonly key: string;
  readonly type: "single_line_text_field" | "list.metaobject_reference";
  readonly value: string;
}

export interface BuildGoogleShoppingMetafieldsInput {
  readonly categoryId?: string | null;
  readonly existingProductId?: string;
  readonly categoryMetafields?: CategoryMetafieldReview | null;
  readonly storeProfileId?: string | null;
  readonly storeId?: string | null;
  readonly title?: string | null;
}

export interface GoogleShoppingMetafieldPlan {
  readonly productMetafields: readonly GoogleShoppingMetafieldWrite[];
  readonly variantMetafields: readonly GoogleShoppingMetafieldWrite[];
  readonly fallbackCategoryMetafields: readonly GoogleShoppingMetafieldWrite[];
}

const APPAREL_CATEGORY_PREFIX = "gid://shopify/TaxonomyCategory/aa-";
const HANDBAG_CATEGORY_PREFIX = "gid://shopify/TaxonomyCategory/aa-5-4";
const GOOGLE_SHOPPING_NAMESPACE = "mm-google-shopping";

function isPreaureumStore(storeProfileId?: string | null, storeId?: string | null): boolean {
  const profile = (storeProfileId ?? "").trim().toLowerCase();
  if (profile.startsWith("preaureum")) return true;
  const id = (storeId ?? "").trim().toLowerCase();
  return id.startsWith("preaureum");
}

function isApparelOrHandbagProduct(input: BuildGoogleShoppingMetafieldsInput): boolean {
  const categoryId = (input.categoryId ?? "").trim();
  return categoryId ? categoryId.startsWith(APPAREL_CATEGORY_PREFIX) : isPreaureumStore(input.storeProfileId, input.storeId);
}

function isHandbagTarget(input: BuildGoogleShoppingMetafieldsInput): boolean {
  const categoryId = (input.categoryId ?? "").trim();
  if (categoryId === HANDBAG_CATEGORY_PREFIX || categoryId.startsWith(`${HANDBAG_CATEGORY_PREFIX}-`)) {
    return true;
  }
  return !categoryId && isPreaureumStore(input.storeProfileId, input.storeId);
}

function readReviewFieldLabels(
  review: CategoryMetafieldReview | null | undefined,
  fieldId: string,
): readonly string[] {
  if (!review) return [];
  const field = review.fields.find((entry) => entry.id === fieldId);
  if (!field) return [];

  let rawValues: readonly string[] = [];
  if (field.decision === "set" && field.values.length > 0) {
    rawValues = field.values;
  } else if (field.decision === "keep" && field.currentValue) {
    try {
      const parsed: unknown = JSON.parse(field.currentValue);
      if (Array.isArray(parsed)) {
        rawValues = parsed.filter((v): v is string => typeof v === "string");
      } else if (typeof parsed === "string") {
        rawValues = [parsed];
      }
    } catch {
      rawValues = [field.currentValue];
    }
  }

  const labelByValue = new Map(field.choices.map((choice) => [choice.value, choice.label]));
  return rawValues
    .map((value) => (labelByValue.get(value) ?? value).trim())
    .filter((label) => label.length > 0 && !label.startsWith("gid://"));
}

function mapLabelToGoogleAgeGroup(label: string): "newborn" | "infant" | "toddler" | "kids" | "adult" | null {
  const lower = label.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes("newborn")) return "newborn";
  if (lower.includes("infant") || lower.includes("babies") || lower.includes("baby") || lower.includes("0-6") || lower.includes("6-12")) {
    return "infant";
  }
  if (lower.includes("toddler") || lower.includes("1-2 year")) return "toddler";
  if (lower.includes("kid") || lower.includes("child")) return "kids";
  if (lower.includes("adult") || lower.includes("teen") || lower.includes("all age") || lower.includes("universal")) {
    return "adult";
  }
  return null;
}

function mapLabelToGoogleGender(label: string): "female" | "male" | "unisex" | null {
  const lower = label.trim().toLowerCase();
  if (!lower) return null;
  if (lower === "female" || lower === "women" || lower === "woman") return "female";
  if (lower === "male" || lower === "men" || lower === "man") return "male";
  if (lower === "unisex") return "unisex";
  return null;
}

function inferAgeGroupFromTitle(title: string | null | undefined): "newborn" | "infant" | "toddler" | "kids" | "adult" {
  const text = (title ?? "").toLowerCase();
  if (/\bnewborn\b/.test(text)) return "newborn";
  if (/\b(infant|baby)\b/.test(text) && !/\bbaby\s+(dragon|yoda|animal|elephant|owl|cat|dog|bear|fox|deer|cow|sloth|turtle|penguin)\b/.test(text)) {
    return "infant";
  }
  if (/\btoddler\b/.test(text)) return "toddler";
  if (/\b(kids|kid's|youth|children|child's|little girls|little boys)\b/.test(text)) return "kids";
  return "adult";
}

function findActiveChoiceIdByLabel(
  review: CategoryMetafieldReview | null | undefined,
  fieldId: string,
  expectedLabels: readonly string[],
): string | null {
  if (!review) return null;
  const field = review.fields.find((entry) => entry.id === fieldId);
  if (!field || !field.active || field.decision === "set" || field.decision === "keep") return null;
  const expectedLower = new Set(expectedLabels.map((label) => label.toLowerCase()));
  const matched = field.choices.find((choice) => expectedLower.has(choice.label.trim().toLowerCase()));
  return matched?.value ?? null;
}

export function buildGoogleShoppingMetafields(
  input: BuildGoogleShoppingMetafieldsInput,
): GoogleShoppingMetafieldPlan {
  // Old reviews can predate category inspection. Do not overwrite an uninspected product.
  const preserve = input.categoryMetafields?.preserveGoogleProductCategory || Boolean(input.existingProductId && !input.categoryMetafields);
  const category = googleProductCategory(input.categoryId, preserve);
  if (!isApparelOrHandbagProduct(input)) {
    return { productMetafields: category ? [category] : [], variantMetafields: [], fallbackCategoryMetafields: [] };
  }

  const review = input.categoryMetafields;
  const ageLabels = readReviewFieldLabels(review, "shopify.age-group");
  const genderLabels = readReviewFieldLabels(review, "shopify.target-gender");
  const colorLabels = readReviewFieldLabels(review, "shopify.color-pattern");

  const resolvedAgeGroup =
    ageLabels.map(mapLabelToGoogleAgeGroup).find((value): value is NonNullable<typeof value> => value !== null)
    ?? inferAgeGroupFromTitle(input.title);

  const resolvedGender =
    genderLabels.map(mapLabelToGoogleGender).find((value): value is NonNullable<typeof value> => value !== null)
    ?? (isHandbagTarget(input) ? "female" : null);

  // Google Merchant Center accepts up to 3 colors separated by "/" (e.g. "Brown/Beige").
  const normalizedColors = [...new Set(colorLabels.map((label) => label.trim()).filter(Boolean))].slice(0, 3);
  const resolvedColor = normalizedColors.length > 0 ? normalizedColors.join("/") : null;

  const variantMetafields: GoogleShoppingMetafieldWrite[] = [
    {
      namespace: GOOGLE_SHOPPING_NAMESPACE,
      key: "age_group",
      type: "single_line_text_field",
      value: resolvedAgeGroup,
    },
    ...(resolvedGender
      ? [{
          namespace: GOOGLE_SHOPPING_NAMESPACE,
          key: "gender",
          type: "single_line_text_field" as const,
          value: resolvedGender,
        }]
      : []),
    {
      namespace: GOOGLE_SHOPPING_NAMESPACE,
      key: "condition",
      type: "single_line_text_field",
      value: "new",
    },
    ...(resolvedColor
      ? [{
          namespace: GOOGLE_SHOPPING_NAMESPACE,
          key: "color",
          type: "single_line_text_field" as const,
          value: resolvedColor,
        }]
      : []),
  ];

  const productMetafields: GoogleShoppingMetafieldWrite[] = resolvedColor
    ? [{
        namespace: GOOGLE_SHOPPING_NAMESPACE,
        key: "color",
        type: "single_line_text_field",
        value: resolvedColor,
      }]
    : [];

  // If AI left active Shopify Category Metafields empty on a handbag/apparel product,
  // fill the deterministic store defaults (Adults / Female) when matching choices exist.
  const fallbackCategoryMetafields: GoogleShoppingMetafieldWrite[] = [];
  const fallbackAgeLabels =
    resolvedAgeGroup === "adult" ? ["Adults", "Adult"]
    : resolvedAgeGroup === "kids" ? ["Kids"]
    : resolvedAgeGroup === "toddler" ? ["Toddlers", "Toddler"]
    : resolvedAgeGroup === "infant" ? ["Babies", "Infant"]
    : ["Newborn"];
  const fallbackAgeId = findActiveChoiceIdByLabel(review, "shopify.age-group", fallbackAgeLabels);
  if (fallbackAgeId) {
    fallbackCategoryMetafields.push({
      namespace: "shopify",
      key: "age-group",
      type: "list.metaobject_reference",
      value: JSON.stringify([fallbackAgeId]),
    });
  }
  if (resolvedGender) {
    const fallbackGenderLabels =
      resolvedGender === "female" ? ["Female"]
      : resolvedGender === "male" ? ["Male"]
      : ["Unisex"];
    const fallbackGenderId = findActiveChoiceIdByLabel(review, "shopify.target-gender", fallbackGenderLabels);
    if (fallbackGenderId) {
      fallbackCategoryMetafields.push({
        namespace: "shopify",
        key: "target-gender",
        type: "list.metaobject_reference",
        value: JSON.stringify([fallbackGenderId]),
      });
    }
  }

  return {
    productMetafields: category ? [...productMetafields, category] : productMetafields,
    variantMetafields,
    fallbackCategoryMetafields,
  };
}

export function mergeMetafieldWrites<T extends { readonly namespace: string; readonly key: string }>(
  primary: readonly T[],
  ...fallbacks: readonly (readonly T[])[]
): T[] {
  const seen = new Set<string>();
  const merged: T[] = [];
  for (const list of [primary, ...fallbacks]) {
    for (const item of list) {
      const id = `${item.namespace}.${item.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      merged.push(item);
    }
  }
  return merged;
}
