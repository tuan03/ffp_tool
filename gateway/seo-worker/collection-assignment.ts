import { z } from "zod";

import { removeTechnicalProductTags } from "../../src/shared/product-tags";

export type CollectionAssignment =
  | { readonly mode: "manual" }
  | { readonly mode: "tags"; readonly tags: readonly string[] }
  | { readonly mode: "conditions"; readonly match: "any" | "all"; readonly productTypes: readonly string[];
      readonly tags: readonly string[]; readonly hasOtherConditions: boolean }
  | { readonly mode: "unsupported"; readonly reason: string };

const ruleSetSchema = z.object({
  appliedDisjunctively: z.boolean(),
  rules: z.array(z.object({ column: z.string(), relation: z.string(), condition: z.string() })).min(1).max(250),
});
const unsupported = { mode: "unsupported", reason: "The collection has conditions that cannot be verified from the outgoing product type and tags." } as const;

export function readCollectionAssignment(ruleSet: unknown): CollectionAssignment {
  if (ruleSet === null) return { mode: "manual" };
  const parsed = ruleSetSchema.safeParse(ruleSet);
  if (!parsed.success) return unsupported;
  const { appliedDisjunctively, rules } = parsed.data;
  const types = new Set<string>();
  const tags = new Set<string>();
  let hasOtherConditions = false;
  for (const { column, relation, condition } of rules) {
    if (relation === "EQUALS" && condition && condition === condition.trim() && condition.length <= 255) {
      if (column === "TYPE") {
        types.add(condition);
        continue;
      }
      if (column === "TAG" && !condition.includes(",") && removeTechnicalProductTags([condition]).length) {
        tags.add(condition);
        continue;
      }
    }
    hasOtherConditions = true;
  }
  if ((hasOtherConditions && !appliedDisjunctively) || (!types.size && !tags.size)) return unsupported;
  if (!types.size && !hasOtherConditions && (!appliedDisjunctively || tags.size === 1)) {
    return { mode: "tags", tags: [...tags] };
  }
  return { mode: "conditions", match: appliedDisjunctively ? "any" : "all",
    productTypes: [...types], tags: [...tags], hasOtherConditions };
}

export type MembershipDecision =
  | { readonly status: "ready"; readonly collectionMembership?: "automatic"; readonly collectionTags?: readonly string[] }
  | { readonly status: "needs_review"; readonly issueCode: "CLASSIFICATION_RULES_UNSUPPORTED" | "CLASSIFICATION_RULES_NOT_MET"; readonly reason: string };

export function describeCollectionAssignment(assignment: CollectionAssignment | undefined): string | undefined {
  if (!assignment || assignment.mode === "manual") return undefined;
  if (assignment.mode === "unsupported") return "Có điều kiện Shopify chưa hỗ trợ kiểm tra tự động.";
  const tags = assignment.tags.map(tag => `tag “${tag}”`);
  const conditions = assignment.mode === "tags" ? tags : [
    ...assignment.productTypes.map(type => `loại “${type}”`), ...tags,
  ];
  if (assignment.mode === "conditions" && assignment.hasOtherConditions) conditions.push("điều kiện Shopify khác");
  const any = assignment.mode === "conditions" && assignment.match === "any";
  return `Yêu cầu ${conditions.length > 1 && any ? "ít nhất một trong các mục " : ""}${conditions.join(any ? " hoặc " : " và ")}.`;
}

export function checkCollectionMembership(
  collection: { readonly title: string; readonly assignment?: CollectionAssignment },
  product: { readonly productType: string; readonly tags: readonly string[]; readonly isPhysicalFallback: boolean },
): MembershipDecision {
  const rule = collection.assignment;
  if (!rule || rule.mode === "manual") return { status: "ready" };
  const automatic = { status: "ready", collectionMembership: "automatic" } as const;
  const tags = new Set(product.tags.map(tag => tag.toLowerCase()));
  const hasTag = (tag: string) => tags.has(tag.toLowerCase());
  const notMet = { status: "needs_review", issueCode: "CLASSIFICATION_RULES_NOT_MET",
    reason: `Loại sản phẩm “${product.productType}” và các tag sẽ gửi chưa đáp ứng điều kiện của collection “${collection.title}”.` } as const;
  if (rule.mode === "tags") {
    // A generic identity match alone cannot justify adding an unrelated collection tag.
    if (product.isPhysicalFallback) return rule.tags.every(hasTag) ? automatic : notMet;
    return { ...automatic, collectionTags: rule.tags };
  }
  if (rule.mode === "conditions") {
    const matchesType = (type: string) => type.toLowerCase() === product.productType.toLowerCase();
    if (rule.match === "all" && !rule.hasOtherConditions && rule.productTypes.every(matchesType) && rule.tags.every(hasTag)) return automatic;
    // A disjunction needs one proven branch. Never manufacture a tag to choose between alternatives.
    if (rule.match === "any" && (rule.productTypes.some(matchesType) || rule.tags.some(hasTag))) return automatic;
    if (!rule.hasOtherConditions) return notMet;
  }
  return { status: "needs_review", issueCode: "CLASSIFICATION_RULES_UNSUPPORTED",
    reason: `Chưa thể xác minh điều kiện Shopify của collection “${collection.title}” từ loại sản phẩm và tag sẽ gửi.` };
}
