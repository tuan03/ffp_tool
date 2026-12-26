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
  readonly preferredFields?: readonly { readonly namespace: string; readonly key: string; readonly value: string }[];
  readonly inferAudience?: boolean;
}

export interface GoogleShoppingMetafieldWrite {
  readonly ownerId: string;
  readonly namespace: "mm-google-shopping";
  readonly key: "condition" | "age_group" | "gender" | "mpn" | "color";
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
  const preferred = new Map(context.preferredFields
    ?.filter(field => field.namespace === "mm-google-shopping" && field.value.trim())
    .map(field => [field.key, field.value]));
  const inferAudience = context.inferAudience !== false;
  const gender = preferred.get("gender") ?? (inferAudience ? resolveGoogleShoppingGender(context) : undefined);
  const writes: GoogleShoppingMetafieldWrite[] = [];
  for (const variant of variants) {
    if (!variant.id.trim()) continue;
    const fields: readonly [GoogleShoppingMetafieldWrite["key"], string | undefined][] = [
      ["condition", preferred.get("condition") ?? "new"],
      ["age_group", preferred.get("age_group") ?? (inferAudience ? resolveGoogleShoppingAgeGroup(variant.selectedOptions) : undefined)],
      ["gender", gender],
      ["color", preferred.get("color")],
      ["mpn", variant.sku?.trim()],
    ];
    for (const [key, value] of fields) {
      if (value) writes.push({ ownerId: variant.id, namespace: "mm-google-shopping", key, type: "single_line_text_field", value });
    }
  }
  return writes;
}

const READ_PRODUCT_VARIANTS_QUERY = `query ReadProductVariantsForGoogleShopping($id: ID!, $after: String) {
  product(id: $id) {
    variants(first: 100, after: $after) {
      pageInfo { hasNextPage endCursor }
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
  interface VariantPage {
    readonly product?: {
      readonly variants: {
        readonly nodes: readonly SyncedVariantMetaInput[];
        readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor?: string | null };
      };
    } | null;
  }
  const variants = new Map<string, SyncedVariantMetaInput>();
  let after: string | null = null;
  do {
    const response: VariantPage = await client.query<VariantPage>(store, READ_PRODUCT_VARIANTS_QUERY, { id: productId, after });
    const page = response.product?.variants;
    if (!page?.nodes.length) throw new Error("GOOGLE_SHOPPING_VARIANTS_UNAVAILABLE");
    const previousCount = variants.size;
    for (const variant of page.nodes) variants.set(variant.id, variant);
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor ?? null;
    if (!after || variants.size === previousCount) throw new Error("GOOGLE_SHOPPING_VARIANTS_INCOMPLETE");
  } while (after);

  const allWrites = buildGoogleShoppingVariantMetafields([...variants.values()], context);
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
    if (result.metafieldsSet?.metafields?.length !== batch.length) throw new Error("GOOGLE_SHOPPING_INCOMPLETE_WRITE");
    written += batch.length;
  }

  return { variantsCount: variants.size, metafieldsWritten: written };
}
