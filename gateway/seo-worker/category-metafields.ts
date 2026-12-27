import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalizeJson } from "../canonical-json";
import { SeoWorkerError } from "./protocol";

export { categoryMetafieldReviewSchema } from "../../src/shared/shopify-category-review";

export interface CategoryMetafieldDefinition {
  readonly id: string;
  readonly name: string;
  readonly namespace: string;
  readonly key: string;
  readonly type: string;
  readonly active: boolean;
  readonly currentValue: string | null;
  readonly choices: readonly { readonly value: string; readonly label: string }[];
  readonly validations: readonly { readonly name: string; readonly value: string | null }[];
}

export interface CategoryMetafieldContext {
  readonly preserveGoogleProductCategory?: boolean;
  readonly attributeEvidence?: readonly CategoryAttributeEvidence[];
  readonly variantEvidence?: readonly { readonly id: string; readonly name: string; readonly value: string }[];
  readonly version: 1;
  readonly storeId: string;
  readonly categoryId: string;
  readonly sourceHash: string;
  readonly fields: readonly CategoryMetafieldDefinition[];
}

export interface CategoryAttributeEvidence {
  readonly fieldId: string;
  readonly source: "profile" | "specifications" | "listing";
  readonly values: readonly string[];
  readonly labels: readonly string[];
}

export const categoryMetafieldProposalSchema = z.object({
  version: z.literal(1), categoryId: z.string().min(1), sourceHash: z.string().length(64),
  fields: z.array(z.object({
    id: z.string().min(1), decision: z.enum(["set", "keep", "missing"]),
    values: z.array(z.string().min(1).max(4000)).max(128),
    imageIds: z.array(z.string().min(1)).max(250), variantIds: z.array(z.string().min(1)).max(250),
    reason: z.string().trim().min(1).max(2000),
  }).strict()).max(250),
}).strict();


export interface CategoryMetafieldReview extends CategoryMetafieldContext {
  readonly fields: readonly (CategoryMetafieldDefinition & {
    readonly decision: "set" | "keep" | "missing";
    readonly values: readonly string[];
    readonly imageIds: readonly string[];
    readonly variantIds: readonly string[];
    readonly reason: string;
    readonly proposedValue: string | null;
  })[];
}

export function categoryMetafieldContextHash(context: Omit<CategoryMetafieldContext, "sourceHash">): string {
  return createHash("sha256").update(canonicalizeJson({ version: context.version, storeId: context.storeId,
    categoryId: context.categoryId, fields: context.fields,
    ...(context.variantEvidence?.length ? { variantEvidence: context.variantEvidence } : {}) })).digest("hex");
}

const SUPPORTED_SCALAR_TYPES = new Set([
  "metaobject_reference",
  "single_line_text_field",
  "multi_line_text_field",
  "boolean",
  "number_integer",
  "number_decimal",
]);
const SUPPORTED_LIST_SCALAR_TYPES = new Set(["metaobject_reference", "single_line_text_field"]);

export type CategoryMetafieldProposalEntry = z.infer<typeof categoryMetafieldProposalSchema>["fields"][number];

export function isActionableCategoryMetafield(definition: CategoryMetafieldDefinition): {
  readonly actionable: boolean;
  readonly blockerReason?: string;
} {
  if (!definition.active) {
    return { actionable: false, blockerReason: "Inactive definition in store; cannot write until activated by operator." };
  }
  const isList = definition.type.startsWith("list.");
  const scalarType = isList ? definition.type.slice(5) : definition.type;
  if (!SUPPORTED_SCALAR_TYPES.has(scalarType) || (isList && !SUPPORTED_LIST_SCALAR_TYPES.has(scalarType))) {
    return { actionable: false, blockerReason: `Unsupported metafield type '${definition.type}'; preserved without modification.` };
  }
  if (scalarType === "metaobject_reference" && definition.choices.length === 0) {
    if (definition.id === "shopify.color-pattern") {
      return { actionable: false, blockerReason: "Shopify chưa có màu để chọn. Kiểm tra bảng màu shopify--color-pattern và quyền tạo metaobject của ứng dụng rồi chạy lại SEO." };
    }
    return { actionable: false, blockerReason: "No store metaobject choices available for this attribute." };
  }
  for (const rule of definition.validations) {
    if (rule.name === "metaobject_definition_id" && scalarType === "metaobject_reference") continue;
    if (!["choices", "min", "max", "list.min", "list.max"].includes(rule.name)) {
      return { actionable: false, blockerReason: `Unsupported validation constraint '${rule.name}'; preserved safely.` };
    }
  }
  return { actionable: true };
}

export function preResolveCategoryMetafields(context: CategoryMetafieldContext): {
  readonly actionableFields: readonly CategoryMetafieldDefinition[];
  readonly preResolvedFields: readonly CategoryMetafieldProposalEntry[];
} {
  const actionableFields: CategoryMetafieldDefinition[] = [];
  const preResolvedFields: CategoryMetafieldProposalEntry[] = [];
  for (const field of context.fields) {
    const status = isActionableCategoryMetafield(field);
    if (status.actionable) {
      actionableFields.push(field);
    } else {
      preResolvedFields.push({
        id: field.id,
        decision: field.currentValue !== null ? "keep" : "missing",
        values: [],
        imageIds: [],
        variantIds: [],
        reason: status.blockerReason ?? "Non-actionable field preserved by server.",
      });
    }
  }
  return { actionableFields, preResolvedFields };
}

export function mergePreResolvedCategoryMetafields(
  context: CategoryMetafieldContext,
  preResolvedFields: readonly CategoryMetafieldProposalEntry[],
  aiActionableEntries: readonly CategoryMetafieldProposalEntry[],
): z.infer<typeof categoryMetafieldProposalSchema> {
  const byId = new Map<string, CategoryMetafieldProposalEntry>();
  for (const entry of preResolvedFields) byId.set(entry.id, entry);
  for (const entry of aiActionableEntries) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry);
  }
  return {
    version: 1,
    categoryId: context.categoryId,
    sourceHash: context.sourceHash,
    fields: context.fields.flatMap(field => {
      const entry = byId.get(field.id);
      return entry ? [entry] : [];
    }),
  };
}

export function serializeCategoryValues(values: readonly string[], definition: CategoryMetafieldDefinition): string {
  const isList = definition.type.startsWith("list.");
  const scalarType = isList ? definition.type.slice(5) : definition.type;
  if (!values.length || new Set(values).size !== values.length || (!isList && values.length !== 1)) {
    throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
  }
  // Complex types and unknown validations require explicit implementation, never a guessed encoding.
  if (!["metaobject_reference", "single_line_text_field", "multi_line_text_field", "boolean", "number_integer", "number_decimal"].includes(scalarType)) {
    throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
  }
  if (isList && !["metaobject_reference", "single_line_text_field"].includes(scalarType)) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
  for (const value of values) {
    if (scalarType === "metaobject_reference" && !definition.choices.some(choice => choice.value === value)) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
    if (scalarType === "boolean" && !["true", "false"].includes(value)) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
    if (scalarType === "number_integer" && !/^-?\d+$/.test(value)) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
    if (scalarType === "number_decimal" && (!/^-?\d+(\.\d+)?$/.test(value) || !Number.isFinite(Number(value)))) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
    for (const validation of definition.validations) {
      if (validation.name === "metaobject_definition_id" && scalarType === "metaobject_reference") continue;
      if (validation.name === "choices") {
        const choices: unknown = JSON.parse(validation.value ?? "[]");
        if (!Array.isArray(choices) || !choices.includes(value)) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
      } else if (validation.name === "min" || validation.name === "max") {
        const measured = scalarType.startsWith("number_") ? Number(value) : value.length;
        const limit = Number(validation.value);
        if (!Number.isFinite(limit) || (validation.name === "min" ? measured < limit : measured > limit)) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
      } else if (validation.name === "list.min" || validation.name === "list.max") {
        const limit = Number(validation.value);
        if (!Number.isFinite(limit) || (validation.name === "list.min" ? values.length < limit : values.length > limit)) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
      } else throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
    }
  }
  return isList ? JSON.stringify(values) : values[0] ?? "";
}

export function validateCategoryMetafieldProposal(value: unknown, context: CategoryMetafieldContext,
  evidence: { readonly imageIds: readonly string[]; readonly variantIds: readonly string[] }): CategoryMetafieldReview {
  if (value == null) throw new SeoWorkerError("CATEGORY_METAFIELDS_REQUIRED");
  const parsed = categoryMetafieldProposalSchema.safeParse(value);
  if (!parsed.success) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
  const proposal = parsed.data;
  if (proposal.categoryId !== context.categoryId || proposal.sourceHash !== context.sourceHash) throw new SeoWorkerError("CATEGORY_METAFIELDS_STALE");
  if (proposal.fields.length !== context.fields.length || new Set(proposal.fields.map(field => field.id)).size !== proposal.fields.length) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
  const fields = context.fields.map(definition => {
    const field = proposal.fields.find(candidate => candidate.id === definition.id);
    if (!field || field.imageIds.some(id => !evidence.imageIds.includes(id)) || field.variantIds.some(id => !evidence.variantIds.includes(id))) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
    if (field.decision !== "set" && field.values.length) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
    if (field.decision === "keep" && definition.currentValue === null) throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
    const fact = context.attributeEvidence?.find(entry => entry.fieldId === definition.id);
    const matches = fact && field.values.length === fact.values.length && fact.values.every(value => field.values.includes(value));
    if (field.decision === "set" && (!definition.active || (!field.imageIds.length && !field.variantIds.length && !matches))) {
      throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID");
    }
    let proposedValue: string | null = null;
    try { if (field.decision === "set") proposedValue = serializeCategoryValues(field.values, definition); }
    catch { throw new SeoWorkerError("CATEGORY_METAFIELDS_INVALID"); }
    // A matching store fact can stand on its own. Never manufacture an image or variant citation.
    if (fact && definition.currentValue === null && isActionableCategoryMetafield(definition).actionable
        && (field.decision === "missing" || matches || fact.source === "profile")) {
      const source = fact.source === "profile" ? "the approved product profile"
        : fact.source === "specifications" ? "product specifications" : "listing details";
      return { ...definition, decision: "set" as const, values: fact.values, imageIds: [], variantIds: [],
        proposedValue: serializeCategoryValues(fact.values, definition), reason: `${fact.labels.join(", ")} confirmed by ${source}.` };
    }
    return { ...definition, ...field, proposedValue };
  });
  return { ...context, fields };
}

export function buildCategoryMetafieldWrites(review: CategoryMetafieldReview): readonly {
  readonly namespace: string; readonly key: string; readonly type: string; readonly value: string;
}[] {
  return review.fields.flatMap(field => field.decision === "set" && field.proposedValue !== null
    ? [{ namespace: field.namespace, key: field.key, type: field.type, value: field.proposedValue }] : []);
}

export function categoryMetafieldProposalFromReview(review: CategoryMetafieldReview): z.infer<typeof categoryMetafieldProposalSchema> {
  return { version: 1, categoryId: review.categoryId, sourceHash: review.sourceHash,
    fields: review.fields.map(({ id, decision, values, imageIds, variantIds, reason }) => ({ id, decision, values: [...values], imageIds: [...imageIds], variantIds: [...variantIds], reason })) };
}

export function revalidateCategoryMetafields(review: CategoryMetafieldReview, current: CategoryMetafieldContext): CategoryMetafieldReview {
  if (review.storeId !== current.storeId || review.categoryId !== current.categoryId) throw new SeoWorkerError("CATEGORY_METAFIELDS_STALE");
  // A retry may observe our already-applied values. Other baseline/schema/choice changes still block.
  const { attributeEvidence: _newFacts, ...catalog } = current;
  const baseline = { ...catalog, fields: current.fields.map(field => {
    const previous = review.fields.find(candidate => candidate.id === field.id);
    return previous?.decision === "set" && field.currentValue === previous.proposedValue
      ? { ...field, currentValue: previous.currentValue } : field;
  }) };
  const hash = categoryMetafieldContextHash(baseline);
  if (hash !== review.sourceHash) throw new SeoWorkerError("CATEGORY_METAFIELDS_STALE");
  // Recheck only the exact facts approved in this review, never infer new values during a retry.
  const approvedFacts = review.attributeEvidence?.filter(fact => review.fields.some(field => field.id === fact.fieldId
    && field.decision === "set" && canonicalizeJson(field.values) === canonicalizeJson(fact.values)));
  return validateCategoryMetafieldProposal(categoryMetafieldProposalFromReview(review), { ...baseline, sourceHash: hash,
    ...(review.preserveGoogleProductCategory ? { preserveGoogleProductCategory: true } : {}),
    ...(approvedFacts?.length ? { attributeEvidence: approvedFacts } : {}) }, {
    imageIds: review.fields.flatMap(field => field.imageIds), variantIds: review.fields.flatMap(field => field.variantIds),
  });
}
