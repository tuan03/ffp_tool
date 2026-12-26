export function getProductProfilesSchemaSql(schema: string): string {
  const qualified = `"${schema.replace(/"/g, "\"\"")}"`;
  return `
CREATE TABLE IF NOT EXISTS ${qualified}.store_product_profiles (
  store_id TEXT NOT NULL,
  profile_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  shopify_product_type TEXT NOT NULL,
  visual_recognition_guide TEXT NOT NULL,
  breadcrumb_hints JSONB NOT NULL DEFAULT '[]'::jsonb,
  option_order JSONB NOT NULL DEFAULT '[]'::jsonb,
  variants JSONB NOT NULL DEFAULT '[]'::jsonb,
  description_template JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT true,
  version INTEGER NOT NULL DEFAULT 1,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (store_id, profile_key)
);

ALTER TABLE ${qualified}.store_product_profiles ADD COLUMN IF NOT EXISTS sales_policy JSONB;
CREATE TABLE IF NOT EXISTS ${qualified}.store_product_profile_rollouts (
  store_id TEXT NOT NULL,
  profile_key TEXT NOT NULL,
  PRIMARY KEY (store_id, profile_key)
);

CREATE INDEX IF NOT EXISTS idx_store_product_profiles_store_active
  ON ${qualified}.store_product_profiles (store_id, is_active, profile_key);
`;
}
