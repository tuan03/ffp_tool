import type { ProductProfileVariant, StoreProductProfileInput } from "./types";

// Starter tables mirror the crawler's presets. Existing saved profiles stay authoritative.
const rugTables = [
  {
    profileKey: "chillgen_rect_rug_v1", displayName: "DES-01 Rectangular Area Rug", shopifyProductType: "Area Rug",
    visualRecognitionGuide: "Rectangular area rug. Exclude runners and small door mats.",
    sizes: [
      ["X-Small: 2x3ft", "RR-XS", 31.90],
      ["Small: 3x5ft", "RR-SM", 66.90],
      ["Medium: 4x6ft", "RR-MD", 101.90],
      ["Large: 5x8ft", "RR-LG", 136.90],
    ],
  },
  {
    profileKey: "chillgen_round_rug_v1", displayName: "DES-02 Round Area Rug", shopifyProductType: "Area Rug",
    visualRecognitionGuide: "Round area rug with circular outline.",
    sizes: [
      ["2x2 ft - XS", "RD-2X2", 30.90],
      ["3x3 ft - S", "RD-3X3", 54.90],
      ["4x4 ft - M", "RD-4X4", 64.90],
      ["5x5 ft - L", "RD-5X5", 94.90],
      ["6x6 ft - XL", "RD-6X6", 124.90],
    ],
  },
  {
    profileKey: "chillgen_shaped_rug_v1", displayName: "DES-03 Shaped / Die-Cut Area Rug", shopifyProductType: "Area Rug",
    visualRecognitionGuide: "Die-cut or irregular outline shaped rug.",
    sizes: [
      ["XS (18\"x18\")", "SH-XS", 24.90],
      ["S (24\"x24\")", "SH-SM", 31.90],
      ["M (36\"x36\")", "SH-MD", 53.90],
      ["L (48\"x48\")", "SH-LG", 63.90],
      ["XL (60\"x60\")", "SH-XL", 93.90],
      ["2XL (72\"x72\")", "SH-2XL", 123.90],
    ],
  },
  {
    profileKey: "chillgen_kitchen_runner_v1", displayName: "DES-04A Kitchen / Entryway Runner", shopifyProductType: "Runner Rug",
    visualRecognitionGuide: "Kitchen or entryway runner, including coordinated sets.",
    sizes: [
      ["XS - 20\"x31\"", "KR-XS", 30.90],
      ["S - 20\"x48\"", "KR-SM", 38.90],
      ["M - 20\"x60\"", "KR-MD", 44.90],
      ["L - 24\"x60\"", "KR-LG", 50.90],
      ["Rug Set 1 (XS + M)", "KR-SET1", 71.90],
      ["Rug Set 2 (XS + L)", "KR-SET2", 76.90],
    ],
  },
  {
    profileKey: "chillgen_hallway_runner_v1", displayName: "DES-04B Hallway Runner", shopifyProductType: "Runner Rug",
    visualRecognitionGuide: "Long narrow runner for a hallway.",
    sizes: [
      ["2x6 ft (Runner)", "HR-2X6", 54.90],
      ["2x8 ft (Runner)", "HR-2X8", 69.90],
      ["2x10 ft (Runner)", "HR-2X10", 84.90],
    ],
  },
  {
    profileKey: "chillgen_doormat_v1", displayName: "DES-05 Doormat", shopifyProductType: "Doormat",
    visualRecognitionGuide: "Single door mat at a doorway. Exclude bath mats.",
    sizes: [
      ["Small: 24\"x16\"", "DM-SM", 25.90],
      ["Medium: 32\"x20\"", "DM-MD", 29.90],
      ["Large: 36\"x24\"", "DM-LG", 34.90],
    ],
  },
] as const;

const bagSizes = [
  ["Medium (11.4\" W x 7.9\" H x 4.7\" D)", "HB-MD", 48.90],
  ["Large (13.8\" W x 10.6\" H x 5.5\" D)", "HB-LG", 68.90],
  ["X-Large (16.1\" W x 13.4\" H x 7.5\" D)", "HB-XL", 99.90],
] as const;

const walletOption = "Would you like to purchase a matching Leather Long Wallet?";
const walletChoices = [["No, thank you", "NW", 0], ["Yes, I want to", "WW", 26]] as const;

function emptyCopyTemplate(): StoreProductProfileInput["descriptionTemplate"] {
  return { prefixHtml: "", suffixHtml: "", aiCopyRules: [] };
}

export function buildRugProfiles(): StoreProductProfileInput[] {
  const sizeOption = "Choose Your Size";
  return rugTables.map(({ sizes, ...profile }) => ({
    ...profile,
    isActive: true,
    descriptionTemplate: emptyCopyTemplate(),
    breadcrumbHints: [profile.shopifyProductType],
    optionOrder: [sizeOption],
    variants: sizes.map(([size, code, price]) => ({ options: { [sizeOption]: size }, code, price, currency: "USD" })),
  }));
}

export const COVER_KEY = "preaureum_bible_cover_v1";
export const BAG_KEY = "preaureum_handbag_v1";
export const WALLET_KEY = "preaureum_handbag_wallet_v1";

export function buildBibleCoverProfile(): StoreProductProfileInput {
  const sizes = [
    ["M", "9.2 × 6.3 × 1.7", 0], ["L", "10.2 × 7 × 1.9", 499],
    ["XL", "11.2 × 8 × 2.4", 899], ["2XL", "12 × 9.1 × 2.48", 1199],
  ] as const;
  const strapOption = "Add Leather Strap?";
  const notebookOption = "Would you like to add a matching Leather Notebook?";
  const variants: ProductProfileVariant[] = [];
  for (const strap of [false, true]) {
    for (const [size, dimensions, extra] of sizes) {
      for (const notebook of [false, true]) {
        variants.push({
          code: ["BC", size, strap ? "S" : "NS", notebook ? "N" : "NN"].join("-"),
          options: {
            [strapOption]: strap ? "Yes" : "No",
            Size: size + " – " + dimensions + " (inch)",
            [notebookOption]: notebook ? "YES (SIZE 5.5X5.8 INCH)" : "NO",
          },
          price: (3894 + extra + (strap ? 399 : 0) + (notebook ? 1699 : 0)) / 100,
          currency: "USD",
        });
      }
    }
  }
  const rows = sizes.map(([size, dimensions]) =>
    "<tr><th scope=\"row\">" + size + "</th><td>" + dimensions + "</td></tr>").join("");
  return {
    profileKey: COVER_KEY, displayName: "Bible Cover", shopifyProductType: "Bible Cover",
    visualRecognitionGuide: "A dedicated, fitted Bible cover or carrying case, often book-shaped with a perimeter zipper, spine, sleeves or open-book interior. A handle is possible. Religious artwork alone on a handbag is not evidence. Exclude standalone books, notebooks and accessories.",
    breadcrumbHints: ["Bible Covers", "Book Covers", "Bible Cases"],
    optionOrder: [strapOption, "Size", notebookOption], variants, isActive: true,
    salesPolicy: {
      fixedPrices: true, requiredCollectionHandle: "bible-covers",
      categoryId: "gid://shopify/TaxonomyCategory/os-1-1", categorySearch: "Book Covers",
    },
    descriptionTemplate: {
      prefixHtml: "",
      suffixHtml: "<h3>Bible Cover Size Guide</h3><table><thead><tr><th>Size</th><th>Dimensions (inches)</th></tr></thead><tbody>"
        + rows + "</tbody></table><p>Measure your Bible before choosing a size.</p>"
        + "<h3>Optional Accessories</h3><p>The base price covers the Bible cover alone. A leather strap and a matching leather notebook (5.5 × 5.8 inches) are available separately. Choose either, both or neither.</p>",
      aiCopyRules: [
        "Use Bible Cover in both titles. Describe the cover and the observed artwork. Do not claim the Bible itself is included or infer the cover material.",
        "Omit accessories from titles. The strap and notebook are optional paid extras. Never present them as included. The server appends sizes and accessories.",
        "Use only matching visual theme collections in addition to Bible Covers. Never assign a handbag, notebook or Bible book collection.",
      ],
    },
  };
}

export function buildHandbagProfiles(): StoreProductProfileInput[] {
  return [false, true].map(withWallet => ({
    profileKey: withWallet ? "preaureum_handbag_wallet_v1" : "preaureum_handbag_v1",
    displayName: withWallet ? "Handbag with optional matching wallet" : "Handbag",
    shopifyProductType: "Leather Handbag",
    visualRecognitionGuide: withWallet
      ? "Handbag with a separate matching long wallet visible in the gallery. Wallet is an optional add-on."
      : "Handbag with no confirmed matching wallet in the gallery.",
    breadcrumbHints: ["Handbags"],
    optionOrder: withWallet ? ["Size", walletOption] : ["Size"],
    variants: bagSizes.flatMap<ProductProfileVariant>(([size, code, price]) => withWallet
      ? walletChoices.map(([label, suffix, extra]) => ({
          options: { Size: size, [walletOption]: label }, code: code + "-" + suffix,
          price: Math.round((price + extra) * 100) / 100, currency: "USD",
        }))
      : [{ options: { Size: size }, code, price, currency: "USD" }]),
    descriptionTemplate: emptyCopyTemplate(),
    isActive: true,
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keep a crawler-verified preset locked. Only a gallery observation can enable the Etsy add-on. */
export function productProfilePresetKey(
  source: string,
  snapshot: unknown,
  analysis?: unknown,
  viewedIds: readonly string[] = [],
): string | undefined {
  if ((source !== "amazon" && source !== "etsy") || !isRecord(snapshot)) return undefined;
  const preset = snapshot.preset;
  if (typeof preset !== "string") return undefined;
  if (rugTables.some(table => table.profileKey === preset) || preset === "preaureum_handbag_wallet_v1") return preset;
  if (preset !== "preaureum_handbag_v1") return undefined;
  if (source !== "etsy" || snapshot.etsyCatalogOnly !== true || snapshot.etsyPriceProfile !== "preaurem"
    || !isRecord(snapshot.etsyWalletCatalog) || snapshot.etsyWalletCatalog.preset !== "preaureum_handbag_wallet_v1"
    || !isRecord(analysis) || !Array.isArray(analysis.evidence)) return preset;
  const confirmed = analysis.evidence.some(entry => isRecord(entry) && typeof entry.imageId === "string"
    && viewedIds.includes(entry.imageId) && typeof entry.observation === "string" && entry.observation.trim()
    && entry.matchingWallet === "visible");
  return confirmed ? "preaureum_handbag_wallet_v1" : preset;
}
