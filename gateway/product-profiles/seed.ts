import { buildBibleCoverProfile, buildEngravedBibleProfile, buildHandbagProfiles, buildNotebookProfiles, buildRugProfiles } from "./store-presets";
import type { ProductProfileVariant, StoreProductProfileInput } from "./types";

const PILLOW_VALUES: readonly (readonly [string, string])[] = [
  ["No Pillowcases", "P0"],
  ['1 Pillowcase (20" x 30")', "P1"],
  ['2 Pillowcases (20" x 30")', "P2"],
  ["2 Pillowcases + 1 Sheet", "P2S"],
  ['4 Pillowcases (20" x 30")', "P4"],
];

function buildBeddingStyleVariants(spec: {
  readonly code: string;
  readonly pillowPrices: Readonly<Record<string, number>>;
  readonly sizes: readonly (readonly [string, string, number])[];
}): ProductProfileVariant[] {
  const variants: ProductProfileVariant[] = [];
  for (const [sizeName, sizeCode, basePrice] of spec.sizes) {
    for (const [pillowName, pillowCode] of PILLOW_VALUES) {
      const surcharge = spec.pillowPrices[pillowCode];
      if (surcharge === undefined) continue;
      const amount = Math.round((basePrice + surcharge) * 100) / 100;
      variants.push({
        code: `${spec.code}-${sizeCode}-${pillowCode}`,
        skuSuffix: `${spec.code}-${sizeCode}-${pillowCode}`,
        options: {
          Size: sizeName,
          "Set Options": pillowName,
        },
        price: amount,
        currency: "USD",
      });
    }
  }
  return variants;
}

function buildJeminiseThrowBlanketVariants(): ProductProfileVariant[] {
  const materials: readonly {
    readonly name: string;
    readonly code: string;
    readonly sizes: readonly (readonly [string, string, number])[];
  }[] = [
    {
      name: "Fleece",
      code: "FL",
      sizes: [
        ['40" x 30"', "4030", 26.9],
        ['50" x 40"', "5040", 36.9],
        ['60" x 50"', "6050", 46.9],
        ['80" x 60"', "8060", 56.9],
      ],
    },
    {
      name: "Sherpa",
      code: "SH",
      sizes: [
        ['40" x 30"', "4030", 41.9],
        ['50" x 40"', "5040", 51.9],
        ['60" x 50"', "6050", 66.9],
        ['80" x 60"', "8060", 76.9],
      ],
    },
  ];
  const variants: ProductProfileVariant[] = [];
  for (const material of materials) {
    for (const [sizeName, sizeCode, price] of material.sizes) {
      variants.push({
        code: `BL-${material.code}-${sizeCode}`,
        skuSuffix: `BL-${material.code}-${sizeCode}`,
        options: {
          Material: material.name,
          Size: sizeName,
        },
        price,
        currency: "USD",
      });
    }
  }
  return variants;
}

function buildJeminiseColoringBlanketVariants(): ProductProfileVariant[] {
  const sizes: readonly (readonly [string, string, number])[] = [
    ['40" x 28"', "4028", 45.99],
    ['60" x 40"', "6040", 54.99],
    ['60" x 50"', "6050", 59.99],
    ['80" x 60"', "8060", 74.99],
  ];
  return sizes.map(([sizeName, sizeCode, price]) => ({
    code: `CB-${sizeCode}`,
    skuSuffix: `CB-${sizeCode}`,
    options: { Size: sizeName },
    price,
    currency: "USD",
  }));
}

function buildJeminiseHoodedBlanketVariants(): ProductProfileVariant[] {
  const sizes: readonly (readonly [string, string, number])[] = [
    ['Kid (50" x 40")', "KID", 48.95],
    ['Youth (60" x 50")', "YTH", 60.95],
    ['Adult (80" x 60")', "ADL", 73.95],
  ];
  const pockets: readonly (readonly [string, string, number])[] = [
    ["No, thanks.", "NP", 0],
    ["Yes.", "PK", 10],
  ];
  const variants: ProductProfileVariant[] = [];
  for (const [sizeName, sizeCode, basePrice] of sizes) {
    for (const [pocketName, pocketCode, surcharge] of pockets) {
      variants.push({
        code: `HB-${sizeCode}-${pocketCode}`,
        skuSuffix: `HB-${sizeCode}-${pocketCode}`,
        options: {
          Size: sizeName,
          Pockets: pocketName,
        },
        price: Math.round((basePrice + surcharge) * 100) / 100,
        currency: "USD",
      });
    }
  }
  return variants;
}

function buildJeminiseSofaCoverVariants(): ProductProfileVariant[] {
  const sizes: readonly (readonly [string, string, number])[] = [
    ['Armchair (1 Seat - 24" Seat)', "1S", 63.9],
    ['Loveseat (2 Seats - 46" Seat)', "2S", 70.9],
    ['Sofa (3 Seats - 66" Seat)', "3S", 80.9],
  ];
  const setOptions: readonly (readonly [string, string, number])[] = [
    ["Sofa Cover Only", "P0", 0],
    ["1 Pillowcase with Insert", "P1I", 15],
    ["2 Pillowcases with Inserts", "P2I", 26],
  ];
  const variants: ProductProfileVariant[] = [];
  for (const [sizeName, sizeCode, basePrice] of sizes) {
    for (const [optionName, optionCode, surcharge] of setOptions) {
      variants.push({
        code: `SC-${sizeCode}-${optionCode}`,
        skuSuffix: `SC-${sizeCode}-${optionCode}`,
        options: {
          Size: sizeName,
          "Set Options": optionName,
        },
        price: Math.round((basePrice + surcharge) * 100) / 100,
        currency: "USD",
      });
    }
  }
  return variants;
}

function buildSizeOnlyVariants(spec: {
  readonly code: string;
  readonly sizes: readonly (readonly [string, string, number])[];
}): ProductProfileVariant[] {
  return spec.sizes.map(([sizeName, sizeCode, price]) => ({
    code: `${spec.code}-${sizeCode}`,
    skuSuffix: `${spec.code}-${sizeCode}`,
    options: { Size: sizeName },
    price,
    currency: "USD",
  }));
}

const QUILT_SET_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Key Specifications &amp; Care</h3>
    <span class="product-tech-specs__badge">Quilt Set</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>Lightweight 3-layer quilted bedspread with decorative diamond/wave stitching. Ideal for Spring, Summer, Fall, or as a stylish winter bed layer.</em></div>
  <div class="product-tech-specs__set-bar">
    <span class="product-tech-specs__set-title">Available Set Options:</span>
    <span class="product-tech-specs__set-pill">Quilt Only</span>
    <span class="product-tech-specs__set-pill">+1 Pillowcase (20" x 30")</span>
    <span class="product-tech-specs__set-pill">+2 Pillowcases (20" x 30")</span>
  </div>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Layer Construction</td><td><strong>3-Layer Quilted Design:</strong> Soft Polyester Microfiber face with vivid fade-resistant print + lightweight poly-cotton batting fill (~120–150 GSM) + breathable microfiber backing.</td></tr>
        <tr><td class="cell-spec-item">Quilting Technique</td><td>Diamond or wave stitching across the entire surface locks batting in place and prevents clumping during machine wash.</td></tr>
        <tr><td class="cell-spec-item">Pillowcase Specs</td><td>Standard 20" x 30" (50 x 76 cm), envelope closure with coordinated print matching the quilt artwork.</td></tr>
        <tr><td class="cell-spec-item">Recommended Season</td><td>Spring, Summer, Fall, air-conditioned rooms, or as a decorative winter coverlet.</td></tr>
        <tr><td class="cell-spec-item">Care &amp; Washing</td><td>Machine wash cold (≤ 30°C / 86°F) on gentle cycle (mesh laundry bag recommended). Tumble dry low or hang dry. Do not bleach or iron on high heat.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

const DUVET_COVER_SET_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Key Specifications &amp; Care</h3>
    <span class="product-tech-specs__badge">Duvet Cover Set</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>Protective outer duvet cover with a hidden bottom zipper closure and 4 interior corner ties. (Duvet insert/filler sold separately).</em></div>
  <div class="product-tech-specs__set-bar">
    <span class="product-tech-specs__set-title">Available Set Options:</span>
    <span class="product-tech-specs__set-pill">Duvet Cover Only</span>
    <span class="product-tech-specs__set-pill">+1 Pillowcase (20" x 30")</span>
    <span class="product-tech-specs__set-pill">+2 Pillowcases (20" x 30")</span>
  </div>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Fabric Material</td><td>100% Premium Brushed Microfiber — high-density weave, ultra-soft, breathable, wrinkle &amp; shrink resistant.</td></tr>
        <tr><td class="cell-spec-item">Construction</td><td>Seamless 2-sided hollow casing (no internal batting/filling inside) designed to fit your own duvet insert.</td></tr>
        <tr><td class="cell-spec-item">Closure &amp; Ties</td><td>Hidden bottom zipper closure + 4 interior corner ties to keep your duvet insert securely anchored.</td></tr>
        <tr><td class="cell-spec-item">Pillowcase Specs</td><td>Standard 20" x 30" (50 x 76 cm), envelope fold closure (no metal zippers).</td></tr>
        <tr><td class="cell-spec-item">Care &amp; Washing</td><td>Zip closed before washing. Machine wash cold (≤ 30°C / 86°F) on gentle cycle. Tumble dry low or hang dry. Do not bleach or iron on high heat.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

const COMFORTER_SET_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Key Specifications &amp; Care</h3>
    <span class="product-tech-specs__badge">Comforter Set</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>Plush all-in-one comforter filled with thick down-alternative microfiber. Ready to use right out of the box with no separate insert needed.</em></div>
  <div class="product-tech-specs__set-bar">
    <span class="product-tech-specs__set-title">Available Set Options:</span>
    <span class="product-tech-specs__set-pill">Comforter Only</span>
    <span class="product-tech-specs__set-pill">+1 Pillowcase</span>
    <span class="product-tech-specs__set-pill">+2 Pillowcases</span>
    <span class="product-tech-specs__set-pill">+2 Pillowcases &amp; 1 Flat Sheet</span>
    <span class="product-tech-specs__set-pill">+4 Pillowcases</span>
  </div>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Outer Shell</td><td>100% Breathable Brushed Microfiber — silk-like softness, hypoallergenic, dust-resistant, and pet hair resistant.</td></tr>
        <tr><td class="cell-spec-item">Batting / Fill</td><td>100% Hypoallergenic Down-Alternative Microfiber Fill, plush high loft (~250–300 GSM) for cozy warmth.</td></tr>
        <tr><td class="cell-spec-item">Stitching Technique</td><td>Precision box-stitch construction keeps filling evenly distributed without clumping or cold spots.</td></tr>
        <tr><td class="cell-spec-item">Recommended Season</td><td>Fall, Winter, cooler climates, and air-conditioned bedrooms.</td></tr>
        <tr><td class="cell-spec-item">Care &amp; Washing</td><td>Machine wash cold (≤ 30°C / 86°F) on gentle cycle (mesh laundry bag recommended). Tumble dry low or hang dry. Do not bleach or iron on high heat.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

const THROW_BLANKET_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Technical Specifications &amp; Sizing</h3>
    <span class="product-tech-specs__badge">Blanket Series</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>Blanket is a versatile personal throw blanket, lightweight and easy to fold. Available in 2 premium fabrics: Fleece and Sherpa.</em></div>
  <h4 class="product-tech-specs__subheading">Dimensions &amp; Applications</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table">
      <thead><tr><th style="width: 25%;">Size</th><th style="width: 35%;">Metric (cm)</th><th style="width: 40%;">Ideal Uses</th></tr></thead>
      <tbody>
        <tr><td class="cell-label">40" x 30"</td><td>102 x 76 cm</td><td>Baby, crib, stroller, desk lap throw, pet bed</td></tr>
        <tr><td class="cell-label">50" x 40"</td><td>127 x 102 cm</td><td>Kids, school naps, travel, airplane, car trips</td></tr>
        <tr><td class="cell-label">60" x 50"</td><td>152 x 127 cm</td><td>Standard couch/sofa movie night, reading wrap</td></tr>
        <tr><td class="cell-label">80" x 60"</td><td>203 x 152 cm</td><td>Twin / Queen bed cover, 2-person sofa cuddle</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading">Material Comparison</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table">
      <thead><tr><th style="width: 25%;">Feature</th><th style="width: 37.5%;">Flannel Fleece</th><th style="width: 37.5%;">Plush Sherpa</th></tr></thead>
      <tbody>
        <tr><td class="cell-label">Construction</td><td><strong>Single-layer:</strong> Flannel Fleece smooth on both sides</td><td><strong>Double-layer:</strong> Printed flannel face + faux sheepskin Sherpa lining</td></tr>
        <tr><td class="cell-label">Weight &amp; Thickness</td><td>~280 - 300 GSM (Lightweight &amp; silky smooth)</td><td>~450 - 480 GSM (Heavyweight, warm &amp; fluffy)</td></tr>
        <tr><td class="cell-label">Touch &amp; Feel</td><td>Silky velvety smooth, breathable and lightweight</td><td>Instant warmth, ultra-soft and plush like real sheepskin</td></tr>
        <tr><td class="cell-label">Recommended Season</td><td>All 4 seasons, AC rooms, summer nights</td><td>Fall &amp; Winter, chilly days, cold climates</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading" style="margin-top: 1.1rem;">Care &amp; Maintenance</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Machine Wash</td><td>Wash in cold water (≤ 30°C / 86°F) on gentle or delicate cycle with like colors.</td></tr>
        <tr><td class="cell-spec-item">Drying</td><td>Tumble dry on low heat or hang dry in shade (microfiber dries naturally fast in breeze).</td></tr>
        <tr><td class="cell-spec-item">Precautions</td><td>Never use chlorine bleach. Do not iron on high heat to protect fiber softness and print colors.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

const COLORING_BLANKET_PREFIX_HTML =
  "<p><strong>DIY Coloring Blanket:</strong> Bring this detailed black-and-white line art design to life with your favorite fabric markers or coloring tools—a fun, cozy creative throw to display and enjoy.</p>";

const COLORING_BLANKET_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Technical Specifications &amp; Sizing</h3>
    <span class="product-tech-specs__badge">Blanket Series</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>Blanket is a versatile personal throw blanket, lightweight and easy to fold. Soft printed front with a smooth black back.</em></div>
  <h4 class="product-tech-specs__subheading">Dimensions &amp; Applications</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table">
      <thead><tr><th style="width: 25%;">Size</th><th style="width: 35%;">Metric (cm)</th><th style="width: 40%;">Ideal Uses</th></tr></thead>
      <tbody>
        <tr><td class="cell-label">40" x 28"</td><td>100 x 72 cm</td><td>Baby, crib, stroller, desk lap throw, pet bed</td></tr>
        <tr><td class="cell-label">60" x 40"</td><td>127 x 102 cm</td><td>Kids, school naps, travel, airplane, car trips</td></tr>
        <tr><td class="cell-label">60" x 50"</td><td>152 x 127 cm</td><td>Standard couch/sofa movie night, reading wrap</td></tr>
        <tr><td class="cell-label">80" x 60"</td><td>203 x 152 cm</td><td>Twin / Queen bed cover, 2-person sofa cuddle</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading" style="margin-top: 1.1rem;">Care &amp; Maintenance</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Machine Wash</td><td>Wash in cold water (≤ 30°C / 86°F) on gentle or delicate cycle with like colors.</td></tr>
        <tr><td class="cell-spec-item">Drying</td><td>Tumble dry on low heat or hang dry in shade (microfiber dries naturally fast in breeze).</td></tr>
        <tr><td class="cell-spec-item">Precautions</td><td>Never use chlorine bleach. Do not iron on high heat to protect fiber softness and print colors.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

const HOODED_BLANKET_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Technical Specifications &amp; Sizing</h3>
    <span class="product-tech-specs__badge">Hooded Blanket Series</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>All-in-one wearable hooded blanket combining the coziness of a throw with the hands-free warmth of a hoodie. Individually printed, cut, and sewn for vibrant, fade-resistant artwork.</em></div>
  <h4 class="product-tech-specs__subheading">Dimensions &amp; Fit</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table">
      <thead><tr><th style="width: 28%;">Size</th><th style="width: 30%;">Metric (cm)</th><th style="width: 42%;">Ideal Fit &amp; Uses</th></tr></thead>
      <tbody>
        <tr><td class="cell-label">Kid (50" x 40")</td><td>127 x 102 cm</td><td>Kids, lounging, reading, nap time, car &amp; travel trips</td></tr>
        <tr><td class="cell-label">Youth (60" x 50")</td><td>152 x 127 cm</td><td>Teens, older kids, petite adults, sofa movie nights</td></tr>
        <tr><td class="cell-label">Adult (80" x 60")</td><td>203 x 152 cm</td><td>Adults, full-body wrap enclosure on couch or bed</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading">Material &amp; Design Features</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Material</td><td>Soft 100% Polyester — lightweight, warm, non-shedding, shrink-resistant, and fade-resistant.</td></tr>
        <tr><td class="cell-spec-item">Design</td><td>Attached cozy hood for head &amp; neck warmth with a generous full-wrap, hands-free fit.</td></tr>
        <tr><td class="cell-spec-item">Pocket Options</td><td>Choose <strong>No, thanks.</strong> (classic open wrap) or <strong>Yes.</strong> (built-in hand-warmer pockets).</td></tr>
        <tr><td class="cell-spec-item">Craftsmanship</td><td>Individually printed, cut, and sewn to order for crisp, vibrant edge-to-edge graphics.</td></tr>
        <tr><td class="cell-spec-item">Recommended Season</td><td>Fall, Winter, cool evenings, and air-conditioned indoor lounging.</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading" style="margin-top: 1.1rem;">Care &amp; Maintenance</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Machine Wash</td><td>Wash in cold water (≤ 30°C / 86°F) on gentle or delicate cycle with mild detergent.</td></tr>
        <tr><td class="cell-spec-item">Drying</td><td>Tumble dry on very low heat or hang dry to preserve ultra-soft texture.</td></tr>
        <tr><td class="cell-spec-item">Precautions</td><td>Never use chlorine bleach. Do not iron on high heat to protect fiber softness and print colors.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

const SHAPED_PILLOW_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Technical Specifications &amp; Sizing</h3>
    <span class="product-tech-specs__badge">Shaped Pillow Series</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>Fully stuffed 3D plush pillow with a smooth crystal velvet exterior and rounded pleated silhouette—a huggable cuddle cushion and decorative accent in one.</em></div>
  <h4 class="product-tech-specs__subheading">Dimensions &amp; Uses</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table">
      <thead><tr><th style="width: 25%;">Size</th><th style="width: 30%;">Metric (cm)</th><th style="width: 45%;">Ideal Uses</th></tr></thead>
      <tbody>
        <tr><td class="cell-label">4"</td><td>10 cm</td><td>Keychain-size keepsake, desk buddy, party favor</td></tr>
        <tr><td class="cell-label">8"</td><td>20 cm</td><td>Mini hug pillow, shelf or car decor</td></tr>
        <tr><td class="cell-label">12"</td><td>30 cm</td><td>Kids' cuddle pillow, stress-relief squeeze</td></tr>
        <tr><td class="cell-label">14"</td><td>35 cm</td><td>Bed or sofa accent, nap companion</td></tr>
        <tr><td class="cell-label">16"</td><td>40 cm</td><td>Statement cushion for bed, couch, or reading nook</td></tr>
        <tr><td class="cell-label">18"</td><td>45 cm</td><td>Giant hug pillow, eye-catching room centerpiece</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading">Material &amp; Construction</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Exterior</td><td>Smooth, soft-touch crystal velvet with vivid fade-resistant printed artwork.</td></tr>
        <tr><td class="cell-spec-item">Filling</td><td>Plush cushion stuffing sewn in for a full, squishy, huggable shape (not removable).</td></tr>
        <tr><td class="cell-spec-item">Construction</td><td>3D shaped silhouette with rounded pleats; no zipper, no pocket.</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading" style="margin-top: 1.1rem;">Care &amp; Maintenance</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Cleaning</td><td>Spot clean with a damp cloth and mild soap.</td></tr>
        <tr><td class="cell-spec-item">Drying</td><td>Air dry completely before use; do not tumble dry on high heat.</td></tr>
        <tr><td class="cell-spec-item">Precautions</td><td>Do not bleach or iron to protect the velvet pile and print colors.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

const POCKET_PILLOW_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Technical Specifications &amp; Sizing</h3>
    <span class="product-tech-specs__badge">Pocket Pillow Series</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>Complete square reading pillow (insert included) with a deep built-in front pocket to keep a book, e-reader, glasses, or remote within reach.</em></div>
  <h4 class="product-tech-specs__subheading">Dimensions &amp; Uses</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table">
      <thead><tr><th style="width: 25%;">Size</th><th style="width: 30%;">Metric (cm)</th><th style="width: 45%;">Ideal Uses</th></tr></thead>
      <tbody>
        <tr><td class="cell-label">12" x 12"</td><td>30 x 30 cm</td><td>Kids' reading corner, small chair accent</td></tr>
        <tr><td class="cell-label">14" x 14"</td><td>35 x 35 cm</td><td>Bed or sofa reading companion, holds a paperback</td></tr>
        <tr><td class="cell-label">18" x 18"</td><td>45 x 45 cm</td><td>Standard throw pillow size, holds hardcovers &amp; tablets</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading">Material &amp; Construction</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Cover Fabric</td><td>Soft-touch woven polyester-linen blend, fade-resistant and wrinkle-resistant.</td></tr>
        <tr><td class="cell-spec-item">Insert</td><td>Supportive pillow insert included—arrives ready to use.</td></tr>
        <tr><td class="cell-spec-item">Pocket &amp; Closure</td><td>Deep front pocket for books, e-readers, notebooks, or glasses; hidden auto-lock zipper for a removable cover.</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading" style="margin-top: 1.1rem;">Care &amp; Maintenance</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Machine Wash</td><td>Remove the insert and machine wash the cover cold (≤ 30°C / 86°F) on gentle cycle.</td></tr>
        <tr><td class="cell-spec-item">Drying</td><td>Tumble dry low or hang dry.</td></tr>
        <tr><td class="cell-spec-item">Precautions</td><td>Do not bleach. Do not iron directly on the printed design.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

const PILLOW_COVER_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Technical Specifications &amp; Sizing</h3>
    <span class="product-tech-specs__badge">Pillow Cover Series</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>Decorative square throw pillow cover with double-sided print and an invisible zipper. Cover only—pillow insert not included.</em></div>
  <h4 class="product-tech-specs__subheading">Dimensions &amp; Fit</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table">
      <thead><tr><th style="width: 25%;">Size</th><th style="width: 30%;">Metric (cm)</th><th style="width: 45%;">Fits Insert</th></tr></thead>
      <tbody>
        <tr><td class="cell-label">18" x 18"</td><td>45 x 45 cm</td><td>Standard 18" square insert — sofa &amp; bed accent</td></tr>
        <tr><td class="cell-label">20" x 20"</td><td>50 x 50 cm</td><td>20" square insert — fuller look on sofas &amp; beds</td></tr>
        <tr><td class="cell-label">24" x 24"</td><td>60 x 60 cm</td><td>24" square insert — oversized statement or floor cushion</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading">Material &amp; Construction</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Fabric</td><td>Soft, breathable polyester with vivid fade-resistant printing.</td></tr>
        <tr><td class="cell-spec-item">Print &amp; Closure</td><td>Double-sided print with an invisible zipper for a clean, seamless finish.</td></tr>
        <tr><td class="cell-spec-item">Package</td><td>1 pillow cover only. Insert sold separately.</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading" style="margin-top: 1.1rem;">Care &amp; Maintenance</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Machine Wash</td><td>Turn inside out and machine wash cold (≤ 30°C / 86°F) on gentle cycle.</td></tr>
        <tr><td class="cell-spec-item">Drying</td><td>Tumble dry low or hang dry.</td></tr>
        <tr><td class="cell-spec-item">Precautions</td><td>Do not bleach. Do not iron directly on the printed design.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

const SOFA_COVER_SUFFIX_HTML = `<div class="product-tech-specs" data-tech-specs-root="true">
  <div class="product-tech-specs__header">
    <h3 class="product-tech-specs__title">Technical Specifications &amp; Sizing</h3>
    <span class="product-tech-specs__badge">Sofa Cover Series</span>
  </div>
  <div class="product-tech-specs__intro-note"><em>Quilted full-coverage furniture protector designed to drape cleanly over the backrest, seat, armrests, and front edge—shielding your couch from pet hair, paws, crumbs, and daily wear.</em></div>
  <div class="product-tech-specs__set-bar">
    <span class="product-tech-specs__set-title">Available Set Options:</span>
    <span class="product-tech-specs__set-pill">Sofa Cover Only</span>
    <span class="product-tech-specs__set-pill">+1 Pillowcase with Insert</span>
    <span class="product-tech-specs__set-pill">+2 Pillowcases with Inserts</span>
  </div>
  <h4 class="product-tech-specs__subheading">Dimensions &amp; Fit Guide</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table">
      <thead><tr><th style="width: 28%;">Size</th><th style="width: 24%;">Seat Width</th><th style="width: 26%;">Flat Size (in / cm)</th><th style="width: 22%;">Best Fit</th></tr></thead>
      <tbody>
        <tr><td class="cell-label">Armchair (1 Seat)</td><td>24" × 24"</td><td>70" × 77" (178 × 196 cm)</td><td>Standard armchair / 1-seater</td></tr>
        <tr><td class="cell-label">Loveseat (2 Seats)</td><td>46" × 24"</td><td>92" × 77" (234 × 196 cm)</td><td>2-seater loveseat</td></tr>
        <tr><td class="cell-label">Sofa (3 Seats)</td><td>66" × 24"</td><td>112" × 77" (285 × 196 cm)</td><td>3-seater couch / sofa</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading">Material &amp; Protection</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Fabric &amp; Quilting</td><td>Soft, breathable Cotton/Polyester Blend with tight quilted stitching for lasting durability and everyday comfort.</td></tr>
        <tr><td class="cell-spec-item">Coverage Layout</td><td>Cross-shaped drape with 40" backrest coverage, 23" armrest flaps on each side, and 13" front drop. Measure seat width arm-to-arm before ordering.</td></tr>
        <tr><td class="cell-spec-item">Pet &amp; Daily Protection</td><td>Anti-slip lightweight design helps guard upholstery against pet hair, muddy paws, light spills, scratches, and dust.</td></tr>
      </tbody>
    </table>
  </div>
  <h4 class="product-tech-specs__subheading" style="margin-top: 1.1rem;">Care &amp; Maintenance</h4>
  <div class="product-tech-specs__table-wrapper">
    <table class="product-tech-specs__table product-tech-specs__table--2col">
      <tbody>
        <tr><td class="cell-spec-item">Machine Wash</td><td>Machine wash cold (≤ 30°C / 86°F) on gentle cycle with similar colors.</td></tr>
        <tr><td class="cell-spec-item">Drying &amp; Ironing</td><td>Tumble dry on low heat or hang dry. Iron on low heat if needed.</td></tr>
        <tr><td class="cell-spec-item">Precautions</td><td>Use non-chlorine bleach only when necessary. Avoid high heat to preserve quilted stitching and print vibrancy.</td></tr>
      </tbody>
    </table>
  </div>
</div>`;

export function buildJeminiseSeedProfiles(): readonly StoreProductProfileInput[] {
  return [
    {
      profileKey: "quilt-set",
      displayName: "Quilt Set (15 variants)",
      shopifyProductType: "Quilt Set",
      visualRecognitionGuide:
        "Flat, lightweight 3-layer quilted bedspread draped over a bed with visible diamond or wave quilting stitch pattern, typically paired with matching pillow shams.",
      breadcrumbHints: ["Quilts", "Quilt Sets", "Bedspreads & Coverlets", "Coverlets"],
      optionOrder: ["Size", "Set Options"],
      variants: buildBeddingStyleVariants({
        code: "QT",
        pillowPrices: { P0: 0, P1: 10, P2: 20 },
        sizes: [
          ['Throw (60" x 70")', "TH", 46.9],
          ['Twin (68" x 86")', "TW", 61.9],
          ['Full (80" x 90")', "FU", 71.9],
          ['Queen (90" x 90")', "QU", 81.9],
          ['King (102" x 91")', "KI", 91.9],
        ],
      }),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: QUILT_SET_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the standard Quilt Set specifications & care table; do not repeat specs, GSM, or washing instructions.",
          "Focus the product description exclusively on visible artwork, visual composition, and bedroom styling.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "duvet-cover-set",
      displayName: "Duvet Cover Set (12 variants)",
      shopifyProductType: "Duvet Cover Set",
      visualRecognitionGuide:
        "Smooth, unquilted outer duvet cover casing draped over a bed with matching pillowcases (no diamond/box quilting stitches on the surface; often shows crisp draped fabric or zipper/tie callout).",
      breadcrumbHints: ["Duvet Covers", "Duvet Cover Sets", "Bedding Duvet Cover Sets"],
      optionOrder: ["Size", "Set Options"],
      variants: buildBeddingStyleVariants({
        code: "DV",
        pillowPrices: { P0: 0, P1: 10, P2: 20 },
        sizes: [
          ['US Twin (68" x 88")', "TW", 34.9],
          ['US Full (78" x 88")', "FU", 44.9],
          ['US Queen (88" x 88")', "QU", 49.9],
          ['US King (104" x 88")', "KI", 59.9],
        ],
      }),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: DUVET_COVER_SET_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the standard Duvet Cover Set specifications & care table; do not repeat fabric specs, zipper/ties, or washing instructions.",
          "Focus the product description exclusively on visible artwork, colors, and bedroom styling.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "comforter-set",
      displayName: "Comforter Set (20 variants)",
      shopifyProductType: "Comforter Set",
      visualRecognitionGuide:
        "Thick, fluffy, high-loft filled comforter draped over a bed with plush volume or box-stitching, paired with matching pillowcases (and optionally a coordinating flat sheet).",
      breadcrumbHints: ["Comforters", "Comforter Sets", "Bed-in-a-Bag"],
      optionOrder: ["Size", "Set Options"],
      variants: buildBeddingStyleVariants({
        code: "CF",
        pillowPrices: { P0: 0, P1: 10, P2: 15, P2S: 45, P4: 25 },
        sizes: [
          ['Twin (68" x 86")', "TW", 64.9],
          ['Full (79" x 90")', "FU", 79.9],
          ['Queen (90" x 90")', "QU", 94.9],
          ['King (104" x 90")', "KI", 109.9],
        ],
      }),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: COMFORTER_SET_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the standard Comforter Set specifications & care table; do not repeat fill GSM, box-stitching, or washing instructions.",
          "Focus the product description exclusively on visible artwork, colors, and bedroom styling.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "throw-blanket",
      displayName: "Throw Blanket (8 variants)",
      shopifyProductType: "Blanket",
      visualRecognitionGuide:
        "Single standalone full-color printed throw blanket (smooth fleece or sherpa), shown flat-lay, folded, held, or draped over a sofa/chair/bed without a hood, without woven fringe/tassel edges, and without black-and-white DIY coloring line art or cemetery grave tribute layout.",
      breadcrumbHints: ["Throws", "Throw Blankets", "Bed Blankets", "Blankets & Throws", "Fleece Blankets"],
      optionOrder: ["Material", "Size"],
      variants: buildJeminiseThrowBlanketVariants(),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: THROW_BLANKET_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the standard Blanket Series sizing, Fleece vs Sherpa comparison, and care table; do not repeat dimensions, GSM, or washing instructions.",
          "Focus the product description on visible artwork, colors, and decorative throw blanket styling.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "woven-blanket",
      displayName: "Woven Blanket (8 variants)",
      shopifyProductType: "Woven Blanket",
      visualRecognitionGuide:
        "Woven tapestry-style throw blanket with visible interlaced/jacquard woven thread texture or fringed/tasseled borders along the edges, shown flat-lay or draped over a sofa/bed.",
      breadcrumbHints: ["Woven Blankets", "Tapestry Blankets", "Throws", "Throw Blankets", "Blankets & Throws"],
      optionOrder: ["Material", "Size"],
      variants: buildJeminiseThrowBlanketVariants().map(variant => ({
        ...variant,
        code: variant.code.replace(/^BL-/, "WB-"),
        skuSuffix: variant.skuSuffix?.replace(/^BL-/, "WB-"),
      })),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: THROW_BLANKET_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the standard Blanket Series sizing and care table; do not repeat dimensions, GSM, or washing instructions.",
          "Focus the product description on visible woven artwork, colors, and decorative throw blanket styling.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "coloring-blanket",
      displayName: "Coloring Blanket (4 variants)",
      shopifyProductType: "Blanket",
      visualRecognitionGuide:
        "DIY color-in throw blanket featuring crisp black-and-white line art outlines (coloring-book style illustrations meant to be colored with fabric markers, sometimes shown partially colored or with markers).",
      breadcrumbHints: ["Coloring Blankets", "Throws", "Blankets & Throws", "Arts & Crafts"],
      optionOrder: ["Size"],
      variants: buildJeminiseColoringBlanketVariants(),
      descriptionTemplate: {
        prefixHtml: COLORING_BLANKET_PREFIX_HTML,
        suffixHtml: COLORING_BLANKET_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline prepends the DIY Coloring Blanket intro and appends the sizing & care table; do not repeat them.",
          "Focus the product description on the black-and-white line art motifs, composition, and coloring appeal.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "hooded-blanket",
      displayName: "Hooded Blanket (6 variants)",
      shopifyProductType: "Hooded Blanket",
      visualRecognitionGuide:
        "Wearable blanket with an attached hood (often shown worn over the shoulders/head or flat-lay with a visible hood silhouette at the top edge, sometimes with hand-warmer pockets).",
      breadcrumbHints: ["Wearable Blankets", "Hooded Blankets", "Throws"],
      optionOrder: ["Size", "Pockets"],
      variants: buildJeminiseHoodedBlanketVariants(),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: HOODED_BLANKET_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the Hooded Blanket Series sizing, material, pocket options, and care table; do not repeat them.",
          "Focus the product description on the visible artwork, colors, and wearable wrap styling.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "grave-blanket",
      displayName: "Grave Blanket (chưa có bảng giá/size)",
      shopifyProductType: "Grave Blanket",
      visualRecognitionGuide:
        "Outdoor cemetery grave blanket / memorial tribute banner laid over a gravesite or styled as a memorial tribute with 'In Loving Memory', portrait photo, dates, angel wings, or cemetery tribute layout.",
      breadcrumbHints: ["Grave Blankets", "Memorial Blankets", "Outdoor Banners", "Cemetery Decorations"],
      optionOrder: [],
      variants: [],
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: "",
        aiCopyRules: [],
      },
      isActive: true,
    },
    {
      profileKey: "sofa-cover",
      displayName: "Sofa Cover (9 variants)",
      shopifyProductType: "Sofa Cover",
      visualRecognitionGuide:
        "Fitted or draped quilted sofa slipcover, couch cover, armrest/seat cushion protector, or sectional sofa cover shown fitted over a sofa, couch, armchair, or loveseat (distinct from a loose decorative throw blanket casually tossed over one corner).",
      breadcrumbHints: ["Sofa Slipcovers", "Slipcovers", "Sofa Covers", "Couch Covers", "Furniture Protectors"],
      optionOrder: ["Size", "Set Options"],
      variants: buildJeminiseSofaCoverVariants(),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: SOFA_COVER_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the standard Sofa Cover Series sizing, coverage layout, material, and care table; do not repeat dimensions, seat widths, or washing instructions.",
          "Focus the product description exclusively on visible artwork, colors, patterns, and living room styling.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "shaped-pillow",
      displayName: "Shaped Pillow (6 variants)",
      shopifyProductType: "Shaped Pillow",
      visualRecognitionGuide:
        "Fully stuffed 3D plush pillow in a novelty silhouette (e.g., giant dumpling / bao bun with rounded pleats, or other character shape) with a velvet exterior; no zipper, no front pocket, not a flat square cushion.",
      breadcrumbHints: ["Plush Pillows", "Stuffed Animals & Plush Toys", "Throw Pillows", "Decorative Pillows"],
      optionOrder: ["Size"],
      variants: buildSizeOnlyVariants({
        code: "SP",
        sizes: [
          ['4" (10 cm)', "04", 29.9],
          ['8" (20 cm)', "08", 39.9],
          ['12" (30 cm)', "12", 44.9],
          ['14" (35 cm)', "14", 49.9],
          ['16" (40 cm)', "16", 54.9],
          ['18" (45 cm)', "18", 59.9],
        ],
      }),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: SHAPED_PILLOW_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the standard Shaped Pillow Series sizing, material, and care table; do not repeat dimensions, fabric, or cleaning instructions.",
          "Focus the product description on the visible character artwork, colors, personalization, and gifting appeal.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "pocket-pillow",
      displayName: "Pocket Pillow (3 variants)",
      shopifyProductType: "Pocket Pillow",
      visualRecognitionGuide:
        "Square reading pillow with a visible built-in front pocket (often holding a book, tablet, or glasses), typically book-lover or reading themed artwork; shown as a complete stuffed pillow.",
      breadcrumbHints: ["Reading & Bed Rest Pillows", "Decorative Pillows & Covers", "Throw Pillows", "Kids' Bedding"],
      optionOrder: ["Size"],
      variants: buildSizeOnlyVariants({
        code: "PP",
        sizes: [
          ['12" x 12"', "12", 35.9],
          ['14" x 14"', "14", 43.9],
          ['18" x 18"', "18", 49.9],
        ],
      }),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: POCKET_PILLOW_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the standard Pocket Pillow Series sizing, pocket, material, and care table; do not repeat dimensions, insert, zipper, or washing instructions.",
          "Focus the product description on the visible artwork, reading theme, personalization, and cozy reading-nook styling.",
        ],
      },
      isActive: true,
    },
    {
      profileKey: "pillow-cover",
      displayName: "Pillow Cover (3 variants)",
      shopifyProductType: "Pillow Cover",
      visualRecognitionGuide:
        "Flat square decorative throw pillow / cushion cover with printed artwork on the face, no front pocket and not a 3D novelty shape; shown standalone or styled on a sofa/bed without a matching quilt, duvet, or comforter set.",
      breadcrumbHints: ["Throw Pillow Covers", "Throw Pillows", "Decorative Pillows, Inserts & Covers", "Pillowcases"],
      optionOrder: ["Size"],
      variants: buildSizeOnlyVariants({
        code: "PC",
        sizes: [
          ['18" x 18"', "18", 28.9],
          ['20" x 20"', "20", 30.9],
          ['24" x 24"', "24", 32.9],
        ],
      }),
      descriptionTemplate: {
        prefixHtml: "",
        suffixHtml: PILLOW_COVER_SUFFIX_HTML,
        aiCopyRules: [
          "The pipeline appends the standard Pillow Cover Series sizing, material, cover-only note, and care table; do not repeat dimensions, zipper, or washing instructions.",
          "Never claim a pillow insert is included. Focus the product description on the visible artwork, colors, personalization, and room styling.",
        ],
      },
      isActive: true,
    },
  ];
}

export function buildDefaultProfilesForStore(storeId: string): readonly StoreProductProfileInput[] {
  const base = storeId.trim().toLowerCase().split("--")[0] ?? "";
  if (/^preaureu?m(?:[-_]|$)/.test(base)) {
    return [...buildHandbagProfiles(), buildBibleCoverProfile(), ...buildNotebookProfiles(), buildEngravedBibleProfile()];
  }
  if (base === "capozen" || /^chillgen(?:[-_]|$)/.test(base)) return buildRugProfiles();
  if (base.startsWith("jeminise")) {
    return buildJeminiseSeedProfiles();
  }
  return [];
}
