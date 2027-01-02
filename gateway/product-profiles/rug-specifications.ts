import type { StoreProductProfileInput } from "./types";

export const REGULAR_MAT = "chillgen_doormat_v1";
export const COIR_MAT = "chillgen_coir_doormat_v1";
const runner = {
  style: "DES-04", form: "Runner Rug", shape: "Rectangular", weave: "Machine Made",
  material: "Polyester", backing: "Rubber",
  where: "Hallways, entryways, kitchens, bedside areas, and other narrow spaces.",
};
const area = { form: "Area Rug", weave: "Flat Woven", material: "Memory Foam", backing: "Polyester" };
const mat = { style: "DES-05", form: "Doormat", where: "Front doors, covered porches, entryways, mudrooms, and indoor thresholds." };
interface RugSpec {
  style: string;
  form: string;
  shape?: string;
  weave?: string;
  material: string;
  backing?: string;
  where: string;
}
const specs = new Map<string, RugSpec>([
  ["chillgen_rect_rug_v1", { ...area, style: "DES-01", shape: "Rectangular", backing: "Polyester / Epoxy",
    where: "Living rooms, bedrooms, dining areas, home offices, and reading corners." }],
  ["chillgen_round_rug_v1", { ...area, style: "DES-02", shape: "Round",
    where: "Bedrooms, nurseries, playrooms, classrooms, and cozy reading nooks." }],
  ["chillgen_shaped_rug_v1", { ...area, style: "DES-03", shape: "Custom Shape", weave: "Machine Made",
    where: "Kids rooms, nurseries, playrooms, classrooms, and creative spaces." }],
  ["chillgen_kitchen_runner_v1", runner],
  ["chillgen_hallway_runner_v1", runner],
  [REGULAR_MAT, { ...mat, shape: "Rectangular", weave: "Flat Woven", material: "Polyester", backing: "Rubber" }],
  [COIR_MAT, { ...mat, material: "Faux Coir" }],
]);

export function isRugKey(key: unknown): key is string {
  return typeof key === "string" && specs.has(key);
}

export function isMat(key: unknown): boolean {
  return key === REGULAR_MAT || key === COIR_MAT;
}

export function rugMetafields(key: unknown): { namespace: string; key: string; type: "single_line_text_field"; value: string }[] {
  const spec = typeof key === "string" ? specs.get(key) : undefined;
  if (!spec) return [];
  return Object.entries({
    description_style: spec.style, rug_form: spec.form, item_shape: spec.shape,
    weave_type: spec.weave, pile_height: spec.weave ? "Low Pile" : undefined,
    material_type: spec.material, backing_material: spec.backing, where_it_works: spec.where,
  }).flatMap(([name, value]) => value ? [{ namespace: "custom", key: "amazon_" + name, type: "single_line_text_field" as const, value }] : []);
}

const css = "amazon-product-specifications";
function heading(title: string): string {
  return '<h3 class="' + css + '__heading">' + title + '</h3>';
}
function column(title: string, labels: string[], rows: [string, string | undefined][]): string {
  return '<div class="' + css + '__column">' + heading(title)
    + '<table class="' + css + '__table"><thead><tr>' + labels.map(label => '<th scope="col">' + label + '</th>').join("")
    + '</tr></thead><tbody>' + rows.map(([label, value]) => value ? '<tr><th scope="row">' + label + '</th><td>' + value + '</td></tr>' : "").join("")
    + '</tbody></table></div>';
}

export function rugTemplate(key: string): StoreProductProfileInput["descriptionTemplate"] {
  const spec = specs.get(key);
  if (!spec) throw new Error("UNKNOWN_RUG_PROFILE");
  return {
    prefixHtml: "",
    suffixHtml: '<section class="' + css + '" aria-label="Product technical details"><div class="' + css + '__grid">'
      + column("Product Specifications", ["Attribute", "Value"], [["Rug Form", spec.form], ["Item Shape", spec.shape],
        ["Weave Type", spec.weave], ["Pile Height", spec.weave ? "Low Pile" : undefined]])
      + column("Material &amp; Care", ["Item", "Detail"], [["Material Type", spec.material], ["Backing Material", spec.backing]])
      + '</div><div class="' + css + '__where">' + heading("Where It Works") + '<p>' + spec.where + '</p></div></section>',
    aiCopyRules: [
      "Write the design introduction and Key Features only. FFP appends specifications and sizes. Never invent measurements, care instructions, backing or material claims.",
      ...(key === COIR_MAT ? ["The fulfilled surface is Faux Coir. Never claim natural coconut fibers, non-slip backing, waterproofing or washability."] : []),
    ],
  };
}

function escapeText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function withRugSizes(profile: Pick<StoreProductProfileInput, "profileKey" | "descriptionTemplate" | "variants">): StoreProductProfileInput["descriptionTemplate"] {
  const template = profile.descriptionTemplate;
  const spec = specs.get(profile.profileKey);
  const marker = '<div class="' + css + '__where">';
  if (!spec || !template.suffixHtml.includes(marker) || /size guide/i.test(template.suffixHtml)) return template;
  const sizes = [...new Set(profile.variants.map(v => v.options["Choose Your Size"]).filter(Boolean))];
  const singles = new Map<string, string>();
  const rows: [string, string][] = [];
  const combos: string[] = [];
  for (const size of sizes) {
    const match = /(\d+(?:\.\d+)?)\s*"?\s*[x×]\s*(\d+(?:\.\d+)?)\s*("|in\b|ft\b)/i.exec(size);
    if (!match) {
      combos.push(size);
      continue;
    }
    const factor = match[3].toLowerCase() === "ft" ? 30.48 : 2.54;
    const cm = [match[1], match[2]].map(n => Number((Number(n) * factor).toFixed(1)));
    const converted = spec.style === "DES-02" && cm[0] === cm[1] ? "Ø " + cm[0] + " cm" : cm.join(" × ") + " cm";
    rows.push([escapeText(size), converted]);
    singles.set(size.split(" - ")[0], escapeText(match[0]) + " (" + converted + ")");
  }
  for (const label of combos) {
    const parts = /\(([^)]+)\)/.exec(label)?.[1].split("+").map(name => singles.get(name.trim()));
    rows.push([escapeText(label), parts?.length && parts.every(Boolean) ? parts.join(" + ") : "See size option"]);
  }
  if (!rows.length) return template;
  const dimensions = spec.style === "DES-02" ? "Diameter" : spec.style === "DES-03" ? "Bounding dimensions" : "Dimensions";
  const guide = column("Size Guide", ["Size", dimensions], rows);
  return { ...template, suffixHtml: template.suffixHtml.replace(marker, () => guide + marker) };
}
