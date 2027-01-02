import { canonicalizeJson } from "../canonical-json";
import type { WorkerDatabase } from "../seo-worker/database";

import { isRugKey } from "./rug-specifications";
import { buildDefaultProfilesForStore } from "./seed";
import { COVER_KEY, isFixedPreaureumProfile, isNotebookProfile, NOTEBOOK_SET_KEY } from "./store-presets";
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
      sku: sourceId.startsWith("manual:") ? `FFP-${token.slice(7)}-${suffix}` : `AMZ-${token}-${suffix}`,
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

// Match the original JSONB exactly so operator-edited copy is never replaced.
const originalBibleCoverTemplate: StoreProductProfileInput["descriptionTemplate"] = {
  prefixHtml: "",
  suffixHtml: "<h3>Bible Cover Size Guide</h3><table><thead><tr><th>Size</th><th>Dimensions (inches)</th></tr></thead><tbody>"
    + "<tr><th scope=\"row\">M</th><td>9.2 × 6.3 × 1.7</td></tr>"
    + "<tr><th scope=\"row\">L</th><td>10.2 × 7 × 1.9</td></tr>"
    + "<tr><th scope=\"row\">XL</th><td>11.2 × 8 × 2.4</td></tr>"
    + "<tr><th scope=\"row\">2XL</th><td>12 × 9.1 × 2.48</td></tr>"
    + "</tbody></table><p>Measure your Bible before choosing a size.</p>"
    + "<h3>Optional Accessories</h3><p>The base price covers the Bible cover alone. A leather strap and a matching leather notebook (5.5 × 5.8 inches) are available separately. Choose either, both or neither.</p>",
  aiCopyRules: [
    "Use Bible Cover in both titles. Describe the cover and the observed artwork. Do not claim the Bible itself is included or infer the cover material.",
    "Omit accessories from titles. The strap and notebook are optional paid extras. Never present them as included. The server appends sizes and accessories.",
    "Use only matching visual theme collections in addition to Bible Covers. Never assign a handbag, notebook or Bible book collection.",
  ],
};

function originalNotebookTemplate(hasSet: boolean, withTable: boolean): StoreProductProfileInput["descriptionTemplate"] {
  const table = "<h3>Product Specifications</h3><table><thead><tr><th>Feature</th><th>Details</th></tr></thead><tbody>"
    + '<tr><th scope="row">Sheet Size</th><td>5.8″ × 8.5″ (14.7 × 21.6 cm)</td></tr>'
    + '<tr><th scope="row">Size Reference</th><td>Approximately A5</td></tr>'
    + '<tr><th scope="row">Page Count</th><td>200 pages</td></tr>'
    + '<tr><th scope="row">Paper Type</th><td>Lined paper</td></tr>'
    + '<tr><th scope="row">Cover Material</th><td>PU leather</td></tr>'
    + '<tr><th scope="row">Print Options</th><td>One-sided or double-sided printing</td></tr></tbody></table>';
  return {
    prefixHtml: "",
    suffixHtml: withTable
      ? table + (hasSet ? "<h3>Set Options</h3><p>The base price includes the notebook only. Choose Notebook + Pen Set to add a pen and gift box for an extra charge.</p>" : "")
      : "<p>Choose one-sided or double-sided printing.</p>"
        + (hasSet ? "<p>The base price is for the notebook alone. Select Notebook + Pen Set to add the pen and box for an extra charge.</p>" : ""),
    aiCopyRules: [
      "Use Notebook in both titles. Focus on the design. Omit accessories from titles. Do not infer paper, materials, dimensions or page counts.",
      withTable
        ? "The server appends a Product Specifications table. Do not repeat the table, dimensions, page count, paper type, cover material or print options in the description. Choose only relevant theme collections alongside Notebook."
        : "The server appends print options. Do not duplicate them. Choose only relevant theme collections alongside Notebook.",
      hasSet ? "The pen and box are available only in the paid set. Never imply they are included with the notebook. The server appends the set explanation."
        : "Sell only the notebook. Do not offer or promise a pen, gift box or set.",
    ],
  };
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
    const additions = defaults.filter(p => isFixedPreaureumProfile(p.profileKey) || isRugKey(p.profileKey));
    if (!additions.length) return existing.length ? existing : this.importProfiles(normalized, defaults);
    const missing = additions.filter(p => !existing.some(saved => saved.profileKey === p.profileKey));
    const upgrades = additions.flatMap(profile => {
      if (isRugKey(profile.profileKey)) {
        const prior = existing.find(saved => saved.profileKey === profile.profileKey)?.descriptionTemplate;
        if (!prior || prior.suffixHtml.trim()) return [];
        const descriptionTemplate = { ...profile.descriptionTemplate, prefixHtml: prior.prefixHtml,
          aiCopyRules: [...new Set([...prior.aiCopyRules, ...profile.descriptionTemplate.aiCopyRules])].slice(0, 20) };
        return [{ profile: { ...profile, descriptionTemplate }, prior, rollout: ":rug-specs-v1" }];
      }
      const isCover = profile.profileKey === COVER_KEY;
      if (!isCover && !isNotebookProfile(profile.profileKey)) return [];
      const prior = existing.find(saved => saved.profileKey === profile.profileKey)?.descriptionTemplate;
      if (typeof prior?.suffixHtml !== "string" || prior.suffixHtml === profile.descriptionTemplate.suffixHtml) return [];
      const original = isCover ? originalBibleCoverTemplate
        : originalNotebookTemplate(profile.profileKey === NOTEBOOK_SET_KEY, prior.suffixHtml.startsWith("<h3>"));
      const rollout = isCover ? ":bible_cover_features_v1" : ":notebook_features_v1";
      return canonicalizeJson(prior) === canonicalizeJson(original) ? [{ profile, prior, rollout }] : [];
    });
    if (!missing.length && !upgrades.length) return existing;
    await this.database.transaction(async sql => {
      for (const { profile, prior, rollout } of upgrades) {
        const marker = await sql.query(
          "INSERT INTO store_product_profile_rollouts(store_id, profile_key) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING store_id",
          [normalized, profile.profileKey + rollout],
        );
        if (!marker.rows.length) continue;
        await sql.query(
          "UPDATE store_product_profiles SET description_template=$3::jsonb, version=version+1, updated_at=$4 "
          + "WHERE store_id=$1 AND profile_key=$2 AND description_template=$5::jsonb",
          [normalized, profile.profileKey, JSON.stringify(profile.descriptionTemplate), this.now(), JSON.stringify(prior)],
        );
      }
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
