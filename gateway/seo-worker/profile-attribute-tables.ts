import { parseFragment, serialize } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

interface ProfileAttribute {
  readonly key: string;
  readonly value: string;
}

function elements(node: Node): Element[] {
  return "childNodes" in node ? node.childNodes.filter((child): child is Element => "tagName" in child) : [];
}

function cellText(node: Node): string {
  if ("value" in node) return node.value;
  if (!("childNodes" in node) || ("tagName" in node && ["script", "style", "template", "table"].includes(node.tagName))) return "";
  return node.childNodes.map(cellText).join(" ").replace(/\s+/g, " ").trim();
}

function normalize(text: string): string {
  return text.trim().toLowerCase().replace(/[-_\s]+/g, " ").replace(/:$/, "");
}

function attributeValues(key: string, text: string): ProfileAttribute[] {
  if (!text || /\b(?:not|no|without|except|unavailable|ignore|instead of|out of stock)\b/i.test(text)) return [];
  if (/^(?:recommended )?seasons?$/.test(key)) {
    const seasons = /\ball (?:(?:4|four) )?seasons?\b/i.test(text)
      ? ["Spring", "Summer", "Fall", "Winter"]
      : text.match(/\b(?:spring|summer|fall|autumn|winter)\b/gi) ?? [];
    return seasons.map(value => ({ key: "season", value: /^autumn$/i.test(value) ? "Fall" : value }));
  }
  if (["warmth rating", "warmth", "weight & thickness", "weight and thickness"].includes(key)) {
    // A GSM number or "heavyweight" alone does not establish a warmth rating.
    const ratings = text.match(/\b(?:extra[ -]warm|lightweight|warm|all[ -]season|medium)\b/gi) ?? [];
    return ratings.filter(value => !key.startsWith("weight") || !/^medium$/i.test(value))
      .map(value => ({ key: "warmth rating", value }));
  }
  return [{ key, value: text }];
}

function matchedColumns(headers: readonly string[], offered: readonly string[]): number[] {
  const columns = new Set<number>();
  for (const option of offered) {
    const exact = headers.includes(option);
    const matches = headers.flatMap((header, index) => {
      if (/\b(?:no|non|without|unavailable|out of stock)\b/.test(header)) return [];
      const matchesOption = exact ? header === option : option.length >= 4 && header.endsWith(" " + option);
      return matchesOption ? [index + 1] : [];
    });
    if (matches.length === 1) columns.add(matches[0]);
  }
  return [...columns];
}

function tableAttributes(table: Element, offered: readonly string[]): ProfileAttribute[] {
  const rows = elements(table).flatMap(group => ["thead", "tbody"].includes(group.tagName) ? elements(group) : [])
    .filter(row => row.tagName === "tr").map(row => elements(row).filter(cell => ["th", "td"].includes(cell.tagName)));
  const first = rows[0];
  if (!first || first.length < 2 || rows.some(row => row.length !== first.length ||
      row.some(cell => cell.attrs.some(attr => ["colspan", "rowspan"].includes(attr.name))))) return [];
  const hasHeaders = first.slice(1).every(cell => cell.tagName === "th");
  if (!hasHeaders && first.length !== 2) return [];
  const headers = first.slice(1).map(cell => normalize(cellText(cell)));
  // Only compare the columns sold by the pinned profile, e.g. "Fleece" in "Flannel Fleece".
  const isShared = first.length === 2 && (!hasHeaders || /^(?:value|details|specifications?)$/.test(headers[0]));
  const columns = isShared ? [1] : matchedColumns(headers, offered);
  return rows.slice(hasHeaders ? 1 : 0).flatMap(row => {
    const key = normalize(cellText(row[0]));
    return columns.flatMap(index => attributeValues(key, cellText(row[index])));
  });
}

/** Keep excluded comparison columns out of the plain-text evidence pass as well. */
export function readProfileAttributes(specs: string, options?: Readonly<Record<string, readonly string[]>>): {
  readonly prose: string;
  readonly attributes: readonly ProfileAttribute[];
} {
  if (!/<table\b/i.test(specs)) return { prose: specs, attributes: [] };
  const fragment = parseFragment(specs);
  const offered = Object.values(options ?? {}).flat().map(normalize).filter(Boolean);
  const attributes: ProfileAttribute[] = [];
  function visit(node: Node): void {
    if (!("childNodes" in node)) return;
    node.childNodes = node.childNodes.filter(child => {
      if ("tagName" in child && child.tagName === "table") {
        attributes.push(...tableAttributes(child, offered));
        return false;
      }
      visit(child);
      return true;
    });
  }
  visit(fragment);
  return { prose: serialize(fragment), attributes };
}
