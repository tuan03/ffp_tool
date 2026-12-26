import type { WorkerDatabase } from "../seo-worker/database";

import { buildDefaultProfilesForStore } from "./seed";
import { COVER_KEY, isNotebookProfile } from "./store-presets";
import { salesPolicySchema, storeProductProfileInputSchema } from "./types";
import type {
  AiProductProfileCatalogEntry,
  CompiledProfileVariant,
  StoreProductProfile,
  StoreProductProfileInput,
} from "./types";

function normalizeStoreId(storeId: string): string {
  const normalized = storeId.trim();
  if (!normalized || normalized.length > 80 || !/^[A-Za-z0-9._:-]+$/.test(normalized)) {
    throw new Error("INVALID_STORE_ID");
  }
  return normalized;
}

function parseJsonField<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw as T;
}

function rowToProfile(row: Record<string, unknown>): StoreProductProfile {
  return {
    storeId: String(row.store_id),
    profileKey: String(row.profile_key),
    displayName: String(row.display_name),
    shopifyProductType: String(row.shopify_product_type),
    visualRecognitionGuide: String(row.visual_recognition_guide),
    breadcrumbHints: parseJsonField<string[]>(row.breadcrumb_hints, []),
    optionOrder: parseJsonField<string[]>(row.option_order, []),
    variants: parseJsonField<StoreProductProfile["variants"]>(row.variants, []),
    descriptionTemplate: parseJsonField<StoreProductProfile["descriptionTemplate"]>(row.description_template, {
      prefixHtml: "",
      suffixHtml: "",
      aiCopyRules: [],
    }),
    ...(row.sales_policy ? { salesPolicy: salesPolicySchema.parse(parseJsonField(row.sales_policy, null)) } : {}),
    isActive: Boolean(row.is_active),
    version: Number(row.version ?? 1),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
  };
}

function sourceToken(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toUpperCase().slice(0, 64) || "SOURCE";
}

export function toAiCatalogSummary(profiles: readonly StoreProductProfile[]): readonly AiProductProfileCatalogEntry[] {
  return profiles
    .filter(profile => profile.isActive)
    .map(profile => ({
      profileKey: profile.profileKey,
      displayName: profile.displayName,
      shopifyProductType: profile.shopifyProductType,
      visualRecognitionGuide: profile.visualRecognitionGuide,
      breadcrumbHints: profile.breadcrumbHints,
    }));
}

export function compileProfileVariants(
  profile: StoreProductProfile,
  sourceId: string,
): readonly CompiledProfileVariant[] {
  const token = sourceToken(sourceId);
  const presetTag = `profile:${profile.storeId}:${profile.profileKey}:v${String(profile.version)}`;
  return profile.variants.map((variant, index) => {
    const suffix = variant.skuSuffix ?? variant.code ?? `V${String(index + 1)}`;
    const currency = variant.currency || "USD";
    const amount = Math.round(variant.price * 100) / 100;
    const compareAt = typeof variant.compareAtPrice === "number" && Number.isFinite(variant.compareAtPrice)
      ? Math.round(variant.compareAtPrice * 100) / 100
      : undefined;
    return {
      id: `${presetTag}:${variant.code}`,
      sku: `AMZ-${token}-${suffix}`,
      sourceAsin: null,
      options: { ...variant.options },
      price: {
        raw: `$${amount.toFixed(2)}`,
        amount,
        currency,
      },
      ...(compareAt !== undefined ? {
        compareAtPrice: {
          raw: `$${compareAt.toFixed(2)}`,
          amount: compareAt,
          currency,
        },
      } : {}),
      surcharge: null,
      metadata: {
        preset: presetTag,
        profileKey: profile.profileKey,
        profileVersion: profile.version,
        inventoryPolicy: "DENY",
        tracked: false,
        requiresShipping: true,
      },
    };
  });
}

export class ProductProfileRepository {
  constructor(
    private readonly database: WorkerDatabase,
    private readonly now: () => number = () => Date.now(),
  ) {}

  async listProfiles(storeId: string, options?: { readonly activeOnly?: boolean }): Promise<StoreProductProfile[]> {
    const normalized = normalizeStoreId(storeId);
    return this.database.transaction(async sql => {
      const query = options?.activeOnly
        ? "SELECT * FROM store_product_profiles WHERE store_id=$1 AND is_active=true ORDER BY profile_key ASC"
        : "SELECT * FROM store_product_profiles WHERE store_id=$1 ORDER BY is_active DESC, profile_key ASC";
      const { rows } = await sql.query(query, [normalized]);
      return rows.map(rowToProfile);
    });
  }

  async getProfile(storeId: string, profileKey: string): Promise<StoreProductProfile | null> {
    const normalized = normalizeStoreId(storeId);
    const key = profileKey.trim().toLowerCase();
    return this.database.transaction(async sql => {
      const { rows } = await sql.query(
        "SELECT * FROM store_product_profiles WHERE store_id=$1 AND profile_key=$2",
        [normalized, key],
      );
      return rows[0] ? rowToProfile(rows[0]) : null;
    });
  }

  async upsertProfile(storeId: string, rawInput: StoreProductProfileInput): Promise<StoreProductProfile> {
    const normalized = normalizeStoreId(storeId);
    const input = storeProductProfileInputSchema.parse(rawInput);
    const ts = this.now();
    return this.database.transaction(async sql => {
      const { rows } = await sql.query(
        `INSERT INTO store_product_profiles (
           store_id, profile_key, display_name, shopify_product_type, visual_recognition_guide,
           breadcrumb_hints, option_order, variants, description_template, is_active, version, created_at, updated_at, sales_policy
         ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10,1,$11,$11,$12::jsonb)
         ON CONFLICT (store_id, profile_key) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           shopify_product_type = EXCLUDED.shopify_product_type,
           visual_recognition_guide = EXCLUDED.visual_recognition_guide,
           breadcrumb_hints = EXCLUDED.breadcrumb_hints,
           option_order = EXCLUDED.option_order,
           variants = EXCLUDED.variants,
           description_template = EXCLUDED.description_template,
           sales_policy = COALESCE(EXCLUDED.sales_policy, store_product_profiles.sales_policy),
           is_active = EXCLUDED.is_active,
           version = store_product_profiles.version + 1,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          normalized,
          input.profileKey,
          input.displayName,
          input.shopifyProductType,
          input.visualRecognitionGuide,
          JSON.stringify(input.breadcrumbHints),
          JSON.stringify(input.optionOrder),
          JSON.stringify(input.variants),
          JSON.stringify(input.descriptionTemplate),
          input.isActive,
          ts,
          input.salesPolicy ? JSON.stringify(input.salesPolicy) : null,
        ],
      );
      const saved = rows[0];
      if (!saved) throw new Error("PROFILE_SAVE_FAILED");
      return rowToProfile(saved);
    });
  }

  async deleteProfile(storeId: string, profileKey: string): Promise<boolean> {
    const normalized = normalizeStoreId(storeId);
    const key = profileKey.trim().toLowerCase();
    return this.database.transaction(async sql => {
      const { rows } = await sql.query(
        "DELETE FROM store_product_profiles WHERE store_id=$1 AND profile_key=$2 RETURNING profile_key",
        [normalized, key],
      );
      return rows.length > 0;
    });
  }

  async importProfiles(
    storeId: string,
    rawProfiles: readonly StoreProductProfileInput[],
  ): Promise<StoreProductProfile[]> {
    const normalized = normalizeStoreId(storeId);
    const validated = rawProfiles.map(item => storeProductProfileInputSchema.parse(item));
    const saved: StoreProductProfile[] = [];
    for (const item of validated) {
      saved.push(await this.upsertProfile(normalized, item));
    }
    return saved;
  }

  /** Add new built-ins once per store. An operator can disable, edit, or remove them later. */
  async ensureStoreDefaultsSeeded(storeId: string): Promise<StoreProductProfile[]> {
    const normalized = normalizeStoreId(storeId);
    const existing = await this.listProfiles(normalized);
    const defaults = buildDefaultProfilesForStore(normalized);
    if (!defaults.length) return existing;
    const additions = defaults.filter(p => p.profileKey === COVER_KEY || isNotebookProfile(p.profileKey));
    if (!additions.length) return existing.length ? existing : this.importProfiles(normalized, defaults);
    const missing = additions.filter(p => !existing.some(saved => saved.profileKey === p.profileKey));
    if (!missing.length) return existing;
    await this.database.transaction(async sql => {
      const pending: StoreProductProfileInput[] = [];
      for (const profile of missing) {
        const marker = await sql.query(
          "INSERT INTO store_product_profile_rollouts(store_id, profile_key) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING store_id",
          [normalized, profile.profileKey],
        );
        if (marker.rows.length) pending.push(profile);
      }
      // The original cover rollout also initialized the two bag profiles on fresh stores.
      const isNew = !existing.length && pending.some(p => p.profileKey === COVER_KEY);
      for (const profile of defaults.filter(p => pending.includes(p) || (isNew && !additions.includes(p)))) {
        await sql.query(
          "INSERT INTO store_product_profiles (store_id, profile_key, display_name, shopify_product_type, visual_recognition_guide, "
          + "breadcrumb_hints, option_order, variants, description_template, is_active, version, created_at, updated_at, sales_policy) "
          + "VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10,1,$11,$11,$12::jsonb) ON CONFLICT DO NOTHING",
          [normalized, profile.profileKey, profile.displayName, profile.shopifyProductType, profile.visualRecognitionGuide,
            JSON.stringify(profile.breadcrumbHints), JSON.stringify(profile.optionOrder), JSON.stringify(profile.variants),
            JSON.stringify(profile.descriptionTemplate), profile.isActive, this.now(), profile.salesPolicy ? JSON.stringify(profile.salesPolicy) : null],
        );
      }
    });
    return this.listProfiles(normalized);
  }
}
