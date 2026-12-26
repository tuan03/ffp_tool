export interface CrawlProductProfile {
  readonly displayName: string;
  readonly shopifyProductType: string;
}

export function resolveCrawlProfiles(profiles: unknown): readonly CrawlProductProfile[] {
  if (!Array.isArray(profiles)) throw new Error("Dữ liệu hồ sơ loại sản phẩm không hợp lệ.");
  const available: CrawlProductProfile[] = [];
  for (const profile of profiles as readonly unknown[]) {
    if (!profile || typeof profile !== "object"
      || !("displayName" in profile) || typeof profile.displayName !== "string"
      || !("shopifyProductType" in profile) || typeof profile.shopifyProductType !== "string"
      || !("isActive" in profile) || typeof profile.isActive !== "boolean"
      || !("variants" in profile) || !Array.isArray(profile.variants)) {
      throw new Error("Dữ liệu hồ sơ loại sản phẩm không hợp lệ.");
    }
    if (profile.isActive && profile.variants.length) {
      available.push({ displayName: profile.displayName, shopifyProductType: profile.shopifyProductType });
    }
  }
  return available;
}
