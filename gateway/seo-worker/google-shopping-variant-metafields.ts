import type { ShopifyGraphqlClient } from "../shopify-graphql-client";
import type { StoreConfig } from "../types";

export interface SyncedVariantMetaInput {
  readonly id: string;
  readonly sku?: string | null;
  readonly selectedOptions: readonly { readonly name: string; readonly value: string }[];
}

export interface GoogleShoppingContext {
  readonly title?: string;
  readonly audience?: string;
  readonly tags?: readonly string[];
}

export interface GoogleShoppingMetafieldWrite {
  readonly ownerId: string;
  readonly namespace: "mm-google-shopping";
  readonly key: "condition" | "age_group" | "gender" | "mpn";
  readonly type: "single_line_text_field";
  readonly value: string;
}

const FEMALE_SIGNAL_RE = /\b(girl|girls|woman|women|female|daughter|daughters|mom|moms|mother|mothers|sister|sisters|wife|grandma|grandmother|aunt|niece|lady|ladies|bride|for her|her)\b/i;
const MALE_SIGNAL_RE = /\b(boy|boys|man|men|male|son|sons|dad|dads|father|fathers|brother|brothers|husband|grandpa|grandfather|uncle|nephew|gentleman|groom|for him|him)\b/i;

const KIDS_LABEL_RE = /\b(kid|kids|child|children|youth|toddler|baby|babies|infant|newborn|crib|junior|jr)\b/i;
const KIDS_DIMENSION_RE = /\b(?:40\s*(?:"|in|inch)?\s*x\s*30|30\s*(?:"|in|inch)?\s*x\s*40|40\s*(?:"|in|inch)?\s*x\s*28|28\s*(?:"|in|inch)?\s*x\s*40|50\s*(?:"|in|inch)?\s*x\s*40|40\s*(?:"|in|inch)?\s*x\s*50|60\s*(?:"|in|inch)?\s*x\s*40|40\s*(?:"|in|inch)?\s*x\s*60)\b/i;

export function resolveGoogleShoppingGender(context: GoogleShoppingContext): "female" | "male" | "unisex" {
  const combined = [
    context.audience ?? "",
    context.title ?? "",
    ...(context.tags ?? []),
  ].join(" ");
  const hasFemale = FEMALE_SIGNAL_RE.test(combined);
  const hasMale = MALE_SIGNAL_RE.test(combined);
  if (hasFemale && !hasMale) return "female";
  if (hasMale && !hasFemale) return "male";
  return "unisex";
}

export function resolveGoogleShoppingAgeGroup(
  selectedOptions: readonly { readonly name: string; readonly value: string }[],
): "kids" | "adult" {
  const sizeOptions = selectedOptions.filter(opt => /size/i.test(opt.name));
  const inspected = (sizeOptions.length > 0 ? sizeOptions : selectedOptions)
    .map(opt => opt.value)
    .join(" ");
  if (KIDS_LABEL_RE.test(inspected) || KIDS_DIMENSION_RE.test(inspected)) {
    return "kids";
  }
  return "adult";
}

export function buildGoogleShoppingVariantMetafields(
  variants: readonly SyncedVariantMetaInput[],
  context: GoogleShoppingContext,
): readonly GoogleShoppingMetafieldWrite[] {
  const gender = resolveGoogleShoppingGender(context);
  const writes: GoogleShoppingMetafieldWrite[] = [];
  for (const variant of variants) {
    if (!variant.id.trim()) continue;
    const ageGroup = resolveGoogleShoppingAgeGroup(variant.selectedOptions);
    writes.push(
      {
        ownerId: variant.id,
        namespace: "mm-google-shopping",
        key: "condition",
        type: "single_line_text_field",
        value: "new",
      },
      {
        ownerId: variant.id,
        namespace: "mm-google-shopping",
        key: "age_group",
        type: "single_line_text_field",
        value: ageGroup,
      },
      {
        ownerId: variant.id,
        namespace: "mm-google-shopping",
        key: "gender",
        type: "single_line_text_field",
        value: gender,
      },
    );
    const sku = variant.sku?.trim();
    if (sku) {
      writes.push({
        ownerId: variant.id,
        namespace: "mm-google-shopping",
        key: "mpn",
        type: "single_line_text_field",
        value: sku,
      });
    }
  }
  return writes;
}

const READ_PRODUCT_VARIANTS_QUERY = `query ReadProductVariantsForGoogleShopping($id: ID!) {
  product(id: $id) {
    variants(first: 100) {
      nodes {
        id
        sku
        selectedOptions {
          name
          value
        }
      }
    }
  }
}`;

const SET_VARIANT_METAFIELDS_MUTATION = `mutation SetGoogleShoppingVariantMetafields($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields {
      id
      key
      value
    }
    userErrors {
      field
      message
      code
    }
  }
}`;

export async function syncGoogleShoppingVariantMetafields(
  client: Pick<ShopifyGraphqlClient, "query">,
  store: StoreConfig,
  productId: string,
  context: GoogleShoppingContext,
): Promise<{ readonly variantsCount: number; readonly metafieldsWritten: number }> {
  const response = await client.query<{
    product?: {
      variants?: {
        nodes?: readonly SyncedVariantMetaInput[];
      };
    } | null;
  }>(store, READ_PRODUCT_VARIANTS_QUERY, { id: productId });

  const variants = response.product?.variants?.nodes ?? [];
  if (variants.length === 0) {
    return { variantsCount: 0, metafieldsWritten: 0 };
  }

  const allWrites = buildGoogleShoppingVariantMetafields(variants, context);
  let written = 0;
  // Shopify metafieldsSet accepts at most 25 metafields per call.
  for (let i = 0; i < allWrites.length; i += 25) {
    const batch = allWrites.slice(i, i + 25);
    const result = await client.query<{
      metafieldsSet?: {
        metafields?: readonly { id: string }[];
        userErrors?: readonly { message: string }[];
      };
    }>(store, SET_VARIANT_METAFIELDS_MUTATION, { metafields: batch });
    const errors = result.metafieldsSet?.userErrors ?? [];
    if (errors.length > 0) {
      throw new Error(`Google Shopping variant metafieldsSet error: ${errors.map(e => e.message).join("; ")}`);
    }
    written += result.metafieldsSet?.metafields?.length ?? batch.length;
  }

  return { variantsCount: variants.length, metafieldsWritten: written };
}
