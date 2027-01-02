import { COIR_MAT, rugTemplate } from "./rug-specifications";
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
  {
    profileKey: COIR_MAT, displayName: "DES-05B Coir Doormat", shopifyProductType: "Doormat",
    visualRecognitionGuide: "Door mat with coir or faux coir surface. Exclude other rug types and coconut artwork.",
    sizes: [
      ["Small: 24\"x16\"", "CDM-SM", 35.90],
      ["Medium: 32\"x20\"", "CDM-MD", 50.90],
      ["Large: 36\"x24\"", "CDM-LG", 65.90],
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
    descriptionTemplate: rugTemplate(profile.profileKey),
    breadcrumbHints: [profile.shopifyProductType],
    optionOrder: [sizeOption],
    variants: sizes.map(([size, code, price]) => ({ options: { [sizeOption]: size }, code, price, currency: "USD" })),
  }));
}

export const COVER_KEY = "preaureum_bible_cover_v1";
export const NIV_KEY = "preaureum_niv_engraved_bible_v1";
export const NIV_SIDE = "Where do you want to custom?";
export const NIV_CHOICES = ["Just The Front", "Front & Back"] as const;
export const NIV_COLLECTION = "niv-engraved-bibles";
export const NOTEBOOK_KEY = "preaureum_notebook_v1";
export const NOTEBOOK_SET_KEY = "preaureum_notebook_set_v1";
export const BAG_KEY = "preaureum_handbag_v1";
export const WALLET_KEY = "preaureum_handbag_wallet_v1";

export function isNotebookProfile(key: unknown): key is typeof NOTEBOOK_KEY | typeof NOTEBOOK_SET_KEY {
  return key === NOTEBOOK_KEY || key === NOTEBOOK_SET_KEY;
}

export function isFixedPreaureumProfile(key: unknown): boolean {
  return key === COVER_KEY || key === NIV_KEY || isNotebookProfile(key);
}

export function buildEngravedBibleProfile(): StoreProductProfileInput {
  return {
    profileKey: NIV_KEY, displayName: "NIV Engraved Bible", shopifyProductType: "NIV Engraved Bible", isActive: true,
    visualRecognitionGuide: "An actual bound New International Version Bible with personalized engraving on the binding. "
      + "Look for printed pages, page edges, a bound spine, or Holy Bible lettering on the book. A Personal Bible or Journal Bible "
      + "can be a Bible with a decorated cover. Exclude empty zippered cases, book sleeves, blank notebooks and other translations.",
    breadcrumbHints: ["Bibles", "Christian Bibles", "New International Version"],
    optionOrder: [NIV_SIDE],
    variants: [
      { code: "NIV-F", options: { [NIV_SIDE]: NIV_CHOICES[0] }, price: 82.99, currency: "USD" },
      { code: "NIV-FB", options: { [NIV_SIDE]: NIV_CHOICES[1] }, price: 102.99, currency: "USD" },
    ],
    salesPolicy: {
      fixedPrices: true, requiredCollectionHandle: NIV_COLLECTION,
      categoryId: "gid://shopify/TaxonomyCategory/me-1-3", categorySearch: "Print Books",
    },
    descriptionTemplate: {
      prefixHtml: "",
      suffixHtml: "<h3>Engraving options</h3><p>Choose Just The Front for front engraving or Front &amp; Back to add back engraving for an extra charge.</p>",
      aiCopyRules: [
        "Use NIV Engraved Bible in the product and SEO titles. Describe the observed design on the actual New International Version Bible.",
        "Describe the book and its engraving consistently in the description, SEO, AEO and alt text. Never infer materials, dimensions, publisher, print size, edition details or included accessories.",
        "Back engraving is an optional upgrade. Never promise a separate message field. The server appends the engraving options to the description.",
        "Select only matching themes alongside NIV Engraved Bibles. Exclude empty covers, handbags, notebooks and other translations.",
      ],
    },
  };
}

const notebookSpecifications = [
  ["Sheet Size", "5.8″ × 8.5″ (14.7 × 21.6 cm)"],
  ["Size Reference", "Approximately A5"],
  ["Page Count", "200 pages"],
  ["Paper Type", "Lined paper"],
  ["Cover Material", "Vegan PU Leather"],
  ["Print Options", "One-sided or double-sided printing"],
  ["Bookmark", "Built-in Ribbon Bookmark"],
  ["Closure", "Elastic Band Closure"],
] as const;

export const PERFECT_FOR_SLOT = "<!--ffp:perfect-for-->";

const notebookTable = "<h3>Product Specifications</h3>"
  + "<table><thead><tr><th>Feature</th><th>Details</th></tr></thead><tbody>"
  + notebookSpecifications.map(([label, value]) => `<tr><th scope="row">${label}</th><td>${value}</td></tr>`).join("")
  + "</tbody></table>";

export function buildNotebookProfiles(): StoreProductProfileInput[] {
  const setOption = "Select Book Set Option";
  const printOption = "Select Print Side";
  return [false, true].map(hasSet => {
    const variants: ProductProfileVariant[] = [];
    for (const withPen of hasSet ? [false, true] : [false]) {
      for (const doubleSided of [false, true]) {
        const options: Record<string, string> = {};
        if (hasSet) options[setOption] = withPen ? "Notebook + Pen Set" : "Notebook Only (No Box, No Pen)";
        options[printOption] = doubleSided ? "Double-sided Print" : "One-sided Print";
        variants.push({
          code: "NB-" + (withPen ? "SET" : "ONLY") + (doubleSided ? "-2" : "-1"),
          options, price: (2599 + (withPen ? 1600 : 0) + (doubleSided ? 395 : 0)) / 100, currency: "USD",
        });
      }
    }
    return {
      profileKey: hasSet ? NOTEBOOK_SET_KEY : NOTEBOOK_KEY,
      displayName: hasSet ? "Notebook with optional pen set" : "Notebook",
      shopifyProductType: "Notebook", isActive: true,
      visualRecognitionGuide: "A bound writing notebook or journal as the main item. Exclude fitted Bible covers and their optional matching notebooks. "
        + (hasSet ? "The main image clearly shows the notebook and a pen together in a presentation box."
          : "The main image shows a notebook without a boxed pen set. Ignore desk props."),
      breadcrumbHints: ["Journals", "Notebooks", "Notebooks & Notepads"],
      optionOrder: hasSet ? [setOption, printOption] : [printOption], variants,
      salesPolicy: {
        fixedPrices: true, requiredCollectionHandle: "notebooks",
        categoryId: "gid://shopify/TaxonomyCategory/os-4-9-9-3", categorySearch: "Journals",
      },
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: notebookTable
          + "<h3>Key Features</h3><p>The smooth vegan PU leather cover feels comfortable in hand, and lined pages keep your notes organized. A built-in ribbon bookmark helps you find your place, while the elastic band keeps the notebook closed in your bag.</p>"
          + PERFECT_FOR_SLOT + (hasSet
          ? "<h3>Set Options</h3><p>The base price includes the notebook only. Choose Notebook + Pen Set to add a pen and gift box for an extra charge.</p>"
          : ""),
        aiCopyRules: [
          "Use Notebook in both titles. Focus on the design. Omit accessories from titles. Do not infer paper, materials, dimensions or page counts.",
          "Use intro and closing for the design. Do not repeat Product Specifications, Key Features, print options or set details. Leave guidance empty. Choose only relevant theme collections alongside Notebook.",
          "Write 3 to 5 distinct English draft.bullets for Perfect For. Each short label and sentence should suggest a concrete use, occasion or recipient suited to the visible artwork and theme. Use natural journal activities if the theme is ambiguous. Do not add headings, feature lists or unsupported claims.",
          hasSet ? "The pen and box are available only in the paid set. Never imply they are included with the notebook. The server appends the set explanation."
            : "Sell only the notebook. Do not offer or promise a pen, gift box or set.",
        ],
      },
    };
  });
}

export function buildBibleCoverProfile(): StoreProductProfileInput {
  const sizes = [
    ["M", [9.2, 6.3, 1.7], 0], ["L", [10.2, 7, 1.9], 499],
    ["XL", [11.2, 8, 2.4], 899], ["2XL", [12, 9.1, 2.48], 1199],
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
            Size: size + " – " + dimensions.join(" × ") + " (inch)",
            [notebookOption]: notebook ? "YES (SIZE 5.5X5.8 INCH)" : "NO",
          },
          price: (3894 + extra + (strap ? 399 : 0) + (notebook ? 1699 : 0)) / 100,
          currency: "USD",
        });
      }
    }
  }
  const rows = sizes.map(([size, dimensions]) => {
    const cells = dimensions.map(inches =>
      `<td>${inches}″<br>${(inches * 2.54).toFixed(1)} cm</td>`).join("");
    return `<tr><th scope="row">${size}</th>${cells}</tr>`;
  }).join("");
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
      suffixHtml: "<h3>Product Specifications</h3><table><tbody>"
        + '<tr><th scope="row">Cover Material</th><td>Vegan PU Leather</td></tr>'
        + '<tr><th scope="row">Print Method</th><td>UV Printing</td></tr>'
        + '<tr><th scope="row">Closure</th><td>Zipper</td></tr>'
        + '<tr><th scope="row">Carrying Strap</th><td>Optional, sold separately</td></tr></tbody></table>'
        + "<h3>Key Features</h3><p>The lightweight cover helps protect the corners and edges of your Bible. Zip it closed to keep loose pages from catching on other items in your bag.</p>"
        + "<h3>Bible Cover Size Guide</h3><table><thead><tr><th>Size</th><th>Height</th><th>Width</th><th>Spine</th></tr></thead><tbody>"
        + rows + "</tbody></table>"
        + "<h3>How to Choose the Right Size</h3><p>The chart shows the size of the cover. With your Bible closed, measure its height from top to bottom, width from the spine to the outer edge, and thickness at the spine. Include any protruding tabs. Compare all three measurements and allow room for the zipper to close comfortably.</p>"
        + "<h3>What's Included &amp; Optional Accessories</h3><p>The base price includes one Bible cover in your chosen size. The Bible is not included.</p>"
        + "<p>You can add the optional leather strap, a matching leather notebook (5.5 × 5.8 inches), or both for an additional charge.</p>"
        + PERFECT_FOR_SLOT
        + "<h3>Care Instructions</h3><p>Wipe the cover with a soft, slightly damp cloth and let it air dry away from direct heat. Avoid soaking or machine washing.</p>",
      aiCopyRules: [
        "Use Bible Cover in both titles. Describe the visible artwork in the intro. Mention personalization only when confirmed by the product's actual form. Describe only supported inputs. Never assume a sample name, verse or back design is editable.",
        "The cover is Vegan PU Leather with UV printing and a zipper. Do not claim waterproofing, water resistance or fade resistance. Omit accessories from titles. Never imply a Bible, handle, strap or notebook is included. The carrying strap and matching notebook are optional paid extras.",
        "Use the closing for the design or verified customization guidance. Leave guidance and style options empty. The server adds specifications, features, sizing, accessories and care. Do not repeat them or suggest numeric fit allowances.",
        "Write 3 to 5 distinct English draft.bullets for Perfect For. Each short label and sentence should suggest a use, occasion or recipient that fits this artwork. Do not add headings, specifications or feature lists.",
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
  if (source === "manual" && isRecord(snapshot) && typeof snapshot.preset === "string") return snapshot.preset;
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
