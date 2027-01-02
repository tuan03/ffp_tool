import { createHash } from "node:crypto";

import { canonicalizeJson } from "../canonical-json";
import { isColorGroup, projectFormColors, projectFreeOptions } from "../product-profiles/color-form";
import { normalizeProfileForm, profileOptionEvidence } from "../product-profiles/profile-form";
import { describeOptionBranches, describeSizeBranches } from "../product-profiles/size-branches";
import { COVER_KEY, isNotebookProfile, NIV_KEY, NOTEBOOK_KEY } from "../product-profiles/store-presets";
import type { OptionRole, ProfileFormContext } from "../product-profiles/profile-form";
import type { GptSeoJob } from "../../src/modules/custom-gpt-seo";
import type { CrawlProduct, CustomizationOptionGroup, ProductCustomization } from "../../src/modules/customization-normalizer";

import { SeoWorkerError } from "./protocol";

export const MAIN_IMAGE_PERSONALIZATION_INSTRUCTIONS = "Use only the main image (firstImageId) for the personalization verdict. Decide either static or custom, even when evidence is imperfect. In reason, write one short sentence naming the decisive visual cue. Consider how the design would be used: a single plausible human name, initials, date or number can be a buyer-editable example based on placement, typography and context. Distinguish those examples from logos, slogans, quotes and fixed artwork. Report hasVisibleCustomizationEvidence true for custom or false for static. Use other gallery images only for separate SEO tasks.";

export const CUSTOMIZER_AUDIT_VERSION = 2 as const;

export type CustomizerAuditOutcome = "valid" | "static" | "redundant" | "missing" | "mismatched" | "incomplete" | "error";
export type CustomizerAuditAction = "keep_current" | "remove_customizer" | "restore_source" | "rebuild_customizer" | "mark_error";
export type CustomizerAuditStatus = "verified_static" | "verified_custom" | "error";

export interface CustomizerAuditSubmission {
  readonly version: 2;
  readonly sourceHash: string;
  readonly outcome: CustomizerAuditOutcome;
  readonly action: CustomizerAuditAction;
  readonly confidence: number;
  readonly reason: string;
  readonly hasVisibleCustomizationEvidence: boolean;
  readonly imageEvidence: readonly {
    readonly imageId: string;
    readonly observation: string;
  }[];
  readonly sourceEvidence: readonly string[];
  readonly targetCustomization?: ProductCustomization;
}

export interface ValidatedCustomizerAudit extends CustomizerAuditSubmission {
  readonly verdict: "static" | "custom";
  readonly auditStatus: CustomizerAuditStatus;
  readonly normalizedCustomization: ProductCustomization | null;
}

interface CustomizerAuditSnapshot {
  readonly current: ProductCustomization | null;
  readonly source: ProductCustomization | null;
  readonly imageIds: readonly string[];
  readonly sourceHash: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneCustomization(value: unknown): ProductCustomization | null {
  if (!isRecord(value)) return null;
  return JSON.parse(JSON.stringify(value)) as ProductCustomization;
}

function hasPurchasedDesignForm(form: ProductCustomization | null): boolean {
  const selection = form?.pricing?.designSelection;
  return selection?.version === 1 && !selection.blockers?.length
    && ((Array.isArray(selection.fixedChoices) && selection.fixedChoices.some(choice =>
      choice?.componentId && choice.optionId && Number.isFinite(choice.amount) && choice.amount >= 0))
      || (Array.isArray(selection.choiceGroupIds) && selection.choiceGroupIds.some(id =>
        form?.pricing?.paidOptionGroups?.some(group => group.id === id && group.options?.length))))
    && Boolean(form?.textInputs?.length || form?.imageInputs?.length || form?.optionGroups?.length);
}

function snapshot(job: GptSeoJob): CustomizerAuditSnapshot | undefined {
  const original = job.execution.originalSnapshot;
  if (job.execution.source !== "amazon" || !isRecord(original)
    || ![1, CUSTOMIZER_AUDIT_VERSION].includes(Number(original.crawlerCustomizerAuditVersion))) return undefined;
  const imageIds = job.input.images.map(image => image.id);
  if (imageIds.length === 0) throw new SeoWorkerError("CUSTOMIZER_AUDIT_IMAGE_REQUIRED");
  const source = projectFormColors(cloneCustomization(original.customizationAuditSource));
  const current = projectFormColors(cloneCustomization(original.customization), source);
  const sourceHash = createHash("sha256").update(canonicalizeJson({ current, source, imageIds })).digest("hex");
  return { current, source, imageIds, sourceHash };
}

export function getCustomizerAuditContext(job: GptSeoJob): {
  readonly version: 2;
  readonly sourceHash: string;
  readonly firstImageId: string;
  readonly imageIds: readonly string[];
  readonly hasCurrentJson: boolean;
  readonly hasSourceJson: boolean;
  readonly current: ProductCustomization | null;
  readonly source: ProductCustomization | null;
  readonly rendererSchema: {
    readonly schemaVersion: 1;
    readonly requiredArrays: readonly string[];
    readonly controlTypes: Readonly<Record<string, string>>;
    readonly referenceRules: readonly string[];
  };
  readonly instructions: string;
} | undefined {
  const audit = snapshot(job);
  if (!audit) return undefined;
  return {
    version: CUSTOMIZER_AUDIT_VERSION,
    sourceHash: audit.sourceHash,
    firstImageId: audit.imageIds[0],
    imageIds: [audit.imageIds[0]],
    hasCurrentJson: audit.current !== null,
    hasSourceJson: audit.source !== null,
    current: audit.current,
    source: audit.source,
    rendererSchema: {
      schemaVersion: 1,
      requiredArrays: ["surfaces", "optionGroups", "textInputs", "imageInputs", "fontGroups", "colorGroups",
        "placements", "conditionalRules", "controlOrder", "assets"],
      controlTypes: { text: "TextInputComponent", image: "ImageInputComponent",
        option: "OptionChooserComponent", font: "FontChooserComponent", color: "ColorChooserComponent" },
      referenceRules: [
        "Every control appears exactly once in controlOrder with the matching type and ID.",
        "componentTypes maps every control ID to its component type; componentParent references only componentTypes IDs.",
        "defaultOptionId, regexChoice, placementId, surfaceId and conditional-rule references resolve exactly once.",
        "Product-specific source, pricing, surfaces, assets, URLs and IDs are preserved from current/source or omitted; never invented.",
      ],
    },
    instructions: hasPurchasedDesignForm(audit.current)
      ? "Amazon confirms a designed offer with editable controls. Preserve the purchased form and its pricing. Describe what is visible in firstImageId; the server retains the verified form even if the image shows only the finished artwork. Use verified_custom for the product classification."
      : `${MAIN_IMAGE_PERSONALIZATION_INSTRUCTIONS} Use firstImageId as the sole imageEvidence entry. For static submit static + remove_customizer. For custom, check current and source JSON for a matching control. Keep a fitting current graph, restore an exact fitting source, or rebuild with complete schemaVersion 1 renderer JSON. Preserve authoritative product, source, pricing, assets, surfaces and IDs. Repair all control references and omit invented data. Empty fontGroups or placements alone are not an error. If required authoritative data are unavailable, retain the custom verdict (hasVisibleCustomizationEvidence: true) and report the configuration issue with error + mark_error. The server validates and applies the exact target.`,
  };
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== "string" || !entry.trim())) return undefined;
  return value.map(entry => String(entry).trim());
}

const TARGET_TOP_LEVEL_KEYS = new Set(["schemaVersion", "source", "product", "surfaces", "optionGroups",
  "textInputs", "imageInputs", "fontGroups", "colorGroups", "placements", "conditionalRules",
  "regexChoices", "controlOrder", "componentParent", "componentTypes", "assets", "pricing", "fingerprint",
  "hasCustomization", "shopifyProductId", "productId"]);
const CONTROL_ARRAYS = [
  ["textInputs", "text", "TextInputComponent"],
  ["imageInputs", "image", "ImageInputComponent"],
  ["optionGroups", "option", "OptionChooserComponent"],
  ["fontGroups", "font", "FontChooserComponent"],
  ["colorGroups", "color", "ColorChooserComponent"],
] as const;

function jsonStringSet(value: unknown, output = new Set<string>()): Set<string> {
  if (typeof value === "string") output.add(value);
  else if (Array.isArray(value)) value.forEach(entry => jsonStringSet(entry, output));
  else if (isRecord(value)) Object.values(value).forEach(entry => jsonStringSet(entry, output));
  return output;
}

function hasForeignProductData(value: unknown, allowed: ReadonlySet<string>, key = ""): boolean {
  if (typeof value === "string") {
    const isProductSpecific = key === "url" || key === "productImageUrl" || key === "shopifyProductId"
      || key === "productId" || key === "fingerprint" || key === "asin" || key === "sku"
      || key === "merchantId" || key === "marketplaceId" || key === "sourceUrl"
      || value.startsWith("gid://") || /^https?:\/\//i.test(value);
    return isProductSpecific && !allowed.has(value);
  }
  if (Array.isArray(value)) return value.some(entry => hasForeignProductData(entry, allowed, key));
  return isRecord(value) && Object.entries(value).some(([childKey, entry]) => hasForeignProductData(entry, allowed, childKey));
}

function matchesBaselineSection(target: Record<string, unknown>, key: string, audit: CustomizerAuditSnapshot,
  allowEmptyArray = false): boolean {
  if (!(key in target)) return true;
  const proposed = target[key];
  if (allowEmptyArray && Array.isArray(proposed) && proposed.length === 0) return true;
  return [audit.current, audit.source].some(baseline => baseline && key in baseline
    && canonicalizeJson(baseline[key]) === canonicalizeJson(proposed));
}

function matchesBaselineOptionGroups(target: Record<string, unknown>, audit: CustomizerAuditSnapshot): boolean {
  const proposed = target.optionGroups;
  if (!Array.isArray(proposed) || proposed.length === 0) return true;
  const knownGroups = [audit.current, audit.source].flatMap(baseline => Array.isArray(baseline?.optionGroups)
    ? baseline.optionGroups : []).map(group => canonicalizeJson(group));
  return proposed.every(group => knownGroups.includes(canonicalizeJson(group)));
}

function parseTargetCustomization(value: unknown, audit: CustomizerAuditSnapshot): ProductCustomization | undefined {
  if (!isRecord(value) || Buffer.byteLength(JSON.stringify(value), "utf8") > 128 * 1024
    || value.schemaVersion !== 1 || value.hasCustomization !== true
    || Object.keys(value).some(key => !TARGET_TOP_LEVEL_KEYS.has(key))) return undefined;
  const componentTypes = value.componentTypes;
  const componentParent = value.componentParent;
  const regexChoices = value.regexChoices;
  const arrayKeys = ["surfaces", "optionGroups", "textInputs", "imageInputs", "fontGroups", "colorGroups",
    "placements", "conditionalRules", "controlOrder", "assets"];
  if (arrayKeys.some(key => !Array.isArray(value[key]) || (value[key] as unknown[]).length > 250)
    || !isRecord(regexChoices) || !isRecord(componentParent) || !isRecord(componentTypes)) return undefined;

  const controls = new Map<string, { readonly orderType: string; readonly componentType: string }>();
  for (const [arrayKey, orderType, componentType] of CONTROL_ARRAYS) {
    for (const entry of value[arrayKey] as unknown[]) {
      if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim() || entry.id.length > 128
        || entry.type !== componentType || typeof entry.label !== "string" || !entry.label.trim()
        || entry.label.length > 200 || typeof entry.required !== "boolean" || controls.has(entry.id)) return undefined;
      controls.set(entry.id, { orderType, componentType });
      if (arrayKey === "optionGroups") {
        if (!Array.isArray(entry.options) || entry.options.length < 1 || entry.options.length > 100
          || typeof entry.defaultOptionId !== "string"
          || (!(isColorGroup(entry) && !entry.required && entry.defaultOptionId === "")
            && !entry.options.some(option => isRecord(option) && option.id === entry.defaultOptionId))
          || entry.options.some(option => !isRecord(option) || typeof option.id !== "string"
            || typeof option.label !== "string" || !option.label.trim())) return undefined;
      }
    }
  }
  const order = value.controlOrder as unknown[];
  if (order.length !== controls.size) return undefined;
  const orderedIds = new Set<string>();
  for (const entry of order) {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.type !== "string"
      || orderedIds.has(entry.id) || controls.get(entry.id)?.orderType !== entry.type) return undefined;
    orderedIds.add(entry.id);
  }
  for (const [id, control] of controls) if (componentTypes[id] !== control.componentType) return undefined;
  const supportedComponentTypes = new Set(["PageContainerComponent", "PreviewContainerComponent",
    "FlatContainerComponent", "FlatRatePriceDeltaContainerComponent", "PlacementContainerComponent",
    ...CONTROL_ARRAYS.map(([, , componentType]) => componentType)]);
  if (Object.entries(componentTypes).some(([id, componentType]) => !id.trim()
    || typeof componentType !== "string" || !supportedComponentTypes.has(componentType))) return undefined;
  if (Object.entries(componentParent).some(([id, parentId]) => !(id in componentTypes)
    || typeof parentId !== "string" || !(parentId in componentTypes))) return undefined;

  const surfaceIds = new Set((value.surfaces as unknown[]).map(entry => isRecord(entry) ? entry.id : undefined));
  const placementIds = new Set<string>();
  for (const entry of value.placements as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== "string" || placementIds.has(entry.id)
      || typeof entry.surfaceId !== "string" || !surfaceIds.has(entry.surfaceId)) return undefined;
    placementIds.add(entry.id);
  }
  for (const entry of value.imageInputs as unknown[]) {
    if (isRecord(entry) && entry.placementId !== null && entry.placementId !== undefined
      && (typeof entry.placementId !== "string" || !placementIds.has(entry.placementId))) return undefined;
  }
  for (const entry of value.textInputs as unknown[]) {
    if (isRecord(entry) && entry.regexChoice !== undefined && entry.regexChoice !== null
      && (typeof entry.regexChoice !== "string" || !isRecord(regexChoices[entry.regexChoice]))) return undefined;
  }
  const choiceIds = new Set<string>();
  for (const arrayKey of ["optionGroups", "fontGroups", "colorGroups"] as const) {
    for (const group of value[arrayKey] as unknown[]) if (isRecord(group) && Array.isArray(group.options)) {
      for (const option of group.options) if (isRecord(option) && typeof option.id === "string") choiceIds.add(option.id);
    }
  }
  if (isRecord(value.pricing) && Array.isArray(value.pricing.paidOptionGroups)) {
    for (const group of value.pricing.paidOptionGroups) if (isRecord(group) && Array.isArray(group.options)) {
      for (const option of group.options) if (isRecord(option) && typeof option.id === "string") choiceIds.add(option.id);
    }
  }
  for (const rule of value.conditionalRules as unknown[]) {
    if (!isRecord(rule) || typeof rule.ownerComponentId !== "string" || !(rule.ownerComponentId in componentTypes)
      || typeof rule.dependentId !== "string" || !(rule.dependentId in componentTypes)
      || !isRecord(rule.matcher) || typeof rule.matcher.componentIdentifier !== "string"
      || !(rule.matcher.componentIdentifier in componentTypes) || rule.matcher.matcherType !== "ChoiceMatcher"
      || !Array.isArray(rule.matcher.choiceIds)
      || rule.matcher.choiceIds.some(choiceId => typeof choiceId !== "string" || !choiceIds.has(choiceId))) return undefined;
  }
  if (!["source", "product", "pricing", "fingerprint", "shopifyProductId", "productId"]
    .every(key => matchesBaselineSection(value, key, audit))
    || !["assets", "surfaces", "placements"].every(key => matchesBaselineSection(value, key, audit, true))
    || !matchesBaselineOptionGroups(value, audit)) throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  const allowedStrings = jsonStringSet(audit.current);
  jsonStringSet(audit.source, allowedStrings);
  if (hasForeignProductData(value, allowedStrings)) throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  return cloneCustomization(value) ?? undefined;
}

export function validateCustomizerAuditSubmission(job: GptSeoJob, value: unknown): ValidatedCustomizerAudit | undefined {
  const audit = snapshot(job);
  if (!audit) return undefined;
  return validateAudit(audit, value, audit);
}

// A server-built target can reference the projected fingerprint and options. The submitted
// source hash, verdict and evidence must still match the original, unmodified capture.
function validateAudit(
  audit: CustomizerAuditSnapshot, value: unknown, compiledFrom: CustomizerAuditSnapshot,
): ValidatedCustomizerAudit {
  if (!isRecord(value)) throw new SeoWorkerError("CUSTOMIZER_AUDIT_REQUIRED");
  const sourceEvidence = stringArray(value.sourceEvidence);
  const imageEvidence = Array.isArray(value.imageEvidence) ? value.imageEvidence : [];
  const outcomes: readonly CustomizerAuditOutcome[] = ["valid", "static", "redundant", "missing", "mismatched", "incomplete", "error"];
  const actions: readonly CustomizerAuditAction[] = ["keep_current", "remove_customizer", "restore_source", "rebuild_customizer", "mark_error"];
  const targetCustomization = value.action === "rebuild_customizer"
    ? parseTargetCustomization(value.targetCustomization, compiledFrom) : undefined;
  if (value.version !== CUSTOMIZER_AUDIT_VERSION || value.sourceHash !== audit.sourceHash
    || !outcomes.includes(value.outcome as CustomizerAuditOutcome)
    || !actions.includes(value.action as CustomizerAuditAction)
    || typeof value.confidence !== "number" || !Number.isFinite(value.confidence)
    || value.confidence < 0 || value.confidence > 1
    || typeof value.hasVisibleCustomizationEvidence !== "boolean"
    || typeof value.reason !== "string" || !value.reason.trim() || value.reason.length > 4000
    || imageEvidence.length !== 1
    || imageEvidence.some(entry => !isRecord(entry) || typeof entry.imageId !== "string"
      || entry.imageId !== audit.imageIds[0] || typeof entry.observation !== "string"
      || !entry.observation.trim() || entry.observation.length > 4000)
    || !sourceEvidence || sourceEvidence.length > 20
    || (value.action === "rebuild_customizer" ? !targetCustomization : value.targetCustomization !== undefined)) {
    throw new SeoWorkerError("CUSTOMIZER_AUDIT_INVALID");
  }
  const outcome = value.outcome as CustomizerAuditOutcome;
  const action = value.action as CustomizerAuditAction;
  const hasVisibleCustomizationEvidence = value.hasVisibleCustomizationEvidence as boolean;
  if (!hasVisibleCustomizationEvidence && (outcome !== "static" || action !== "remove_customizer")) {
    throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  }
  if (hasVisibleCustomizationEvidence && action === "remove_customizer") {
    throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  }
  if (outcome === "valid" && (action !== "keep_current" || !audit.current)) throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  if (action === "remove_customizer" && (outcome !== "static" || sourceEvidence.length === 0)) {
    throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  }
  if (action === "restore_source" && (!audit.source || !["missing", "mismatched"].includes(outcome)
    || value.confidence < 0.9 || sourceEvidence.length === 0)) throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  if (action === "rebuild_customizer" && (!targetCustomization || !["missing", "mismatched", "incomplete"].includes(outcome)
    || value.confidence < 0.9 || sourceEvidence.length === 0)) throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  if (action === "mark_error" && outcome !== "error") throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  if (action === "keep_current" && outcome !== "valid") throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  const auditStatus: CustomizerAuditStatus = action === "remove_customizer" ? "verified_static"
    : action === "mark_error" ? "error" : "verified_custom";
  const normalizedCustomization = action === "remove_customizer" ? null
    : action === "mark_error" ? null
    : action === "restore_source" ? audit.source
      : action === "rebuild_customizer" && targetCustomization ? targetCustomization
        : audit.current;
  const keepPurchasedForm = hasPurchasedDesignForm(audit.current) && action !== "mark_error";
  // The artwork can be static while the buyer still chooses a color.
  const baseline = audit.current ?? audit.source;
  const colorIds = baseline?.optionGroups?.filter(isColorGroup).map(group => group.id) ?? [];
  const colorOnly = !keepPurchasedForm && action === "remove_customizer" && colorIds.length
    ? buildCompiledTargetCustomization(audit, { action: "compile_controls", keepControlIds: colorIds }) : undefined;
  const retainForm = keepPurchasedForm || Boolean(colorOnly);
  const checkedForm = colorOnly || action === "rebuild_customizer"
    ? projectFormColors(colorOnly ?? normalizedCustomization, baseline) : normalizedCustomization;
  return {
    version: CUSTOMIZER_AUDIT_VERSION,
    sourceHash: audit.sourceHash,
    outcome: retainForm ? "valid" : outcome,
    action: retainForm ? "keep_current" : action,
    confidence: value.confidence,
    reason: keepPurchasedForm && action !== "keep_current"
      ? `Amazon confirms the editable form for the offered design. Main image assessment: ${value.reason.trim()}`
      : value.reason.trim(),
    hasVisibleCustomizationEvidence,
    imageEvidence: imageEvidence.map(entry => ({ imageId: String((entry as Record<string, unknown>).imageId),
      observation: String((entry as Record<string, unknown>).observation).trim() })),
    sourceEvidence,
    verdict: retainForm || hasVisibleCustomizationEvidence ? "custom" : "static",
    ...(targetCustomization && !keepPurchasedForm ? { targetCustomization } : {}),
    auditStatus: retainForm ? "verified_custom" : auditStatus,
    normalizedCustomization: keepPurchasedForm ? audit.current : checkedForm,
  };
}

export function resolveCustomizerObservation(job: GptSeoJob, value: unknown): ValidatedCustomizerAudit {
  const audit = snapshot(job);
  if (!audit) throw new SeoWorkerError("CUSTOMIZER_AUDIT_NOT_AVAILABLE");
  if (!isRecord(value) || value.sourceHash !== audit.sourceHash) throw new SeoWorkerError("CUSTOMIZER_AUDIT_INVALID");
  if (!("decision" in value)) {
    const validated = validateCustomizerAuditSubmission(job, value);
    if (!validated) throw new SeoWorkerError("CUSTOMIZER_AUDIT_INVALID");
    return validated;
  }
  const { decision, imageId, observation } = value;
  if (imageId !== audit.imageIds[0] || typeof observation !== "string" || !observation.trim()
    || !["keep_current", "restore_source", "static"].some(action => action === decision)) {
    throw new SeoWorkerError("CUSTOMIZER_AUDIT_INVALID");
  }
  const form = decision === "keep_current" ? audit.current : audit.source;
  const hasControls = (candidate: ProductCustomization | null): boolean => CONTROL_ARRAYS.some(([key]) =>
    Array.isArray(candidate?.[key]) && candidate[key].some(control => typeof control?.id === "string" && Boolean(control.id.trim())));
  if (decision !== "static" && !hasControls(form)) {
    throw new SeoWorkerError(hasControls(audit.current) || hasControls(audit.source)
      ? "CUSTOMIZER_AUDIT_UNSAFE" : "CUSTOMIZER_FORM_MISSING");
  }
  const validated = validateCustomizerAuditSubmission(job, {
    version: CUSTOMIZER_AUDIT_VERSION, sourceHash: audit.sourceHash, confidence: 1,
    outcome: decision === "static" ? "static" : decision === "keep_current" ? "valid" : "mismatched",
    action: decision === "static" ? "remove_customizer" : decision,
    hasVisibleCustomizationEvidence: decision !== "static",
    reason: observation, imageEvidence: [{ imageId, observation }],
    sourceEvidence: [decision === "static" ? "No corresponding editable target in the main image."
      : decision === "keep_current" ? "Editable controls from the saved product form." : "Editable controls from the captured source form."],
  });
  if (!validated) throw new SeoWorkerError("CUSTOMIZER_AUDIT_INVALID");
  return validated;
}

export function getSavedCustomizerAudit(job: GptSeoJob): ValidatedCustomizerAudit | undefined {
  const saved = job.checkpoints.customizerAudit;
  if (!isRecord(saved) || saved.sourceHash !== snapshot(job)?.sourceHash
    || saved.version !== CUSTOMIZER_AUDIT_VERSION
    || !["verified_static", "verified_custom", "error"].includes(String(saved.auditStatus))) return undefined;
  return saved as unknown as ValidatedCustomizerAudit;
}

export interface CustomizerControlSummary {
  readonly id: string;
  readonly kind: "text" | "image" | "option" | "font" | "color";
  readonly label: string;
  readonly required: boolean;
  readonly choicesCount?: number;
  readonly choiceSample?: readonly string[];
}

export interface CustomizerControlDigest {
  readonly version: 2;
  readonly sourceHash: string;
  readonly firstImageId: string;
  readonly hasCurrentJson: boolean;
  readonly hasSourceJson: boolean;
  readonly hasPurchasedDesignForm: boolean;
  readonly currentControls: readonly CustomizerControlSummary[];
  readonly optionBranches?: ReturnType<typeof describeOptionBranches>;
  readonly sizeBranches?: ReturnType<typeof describeSizeBranches>;
  readonly optionalExtras?: readonly CustomizerControlSummary[];
  readonly unresolvedOptions?: readonly CustomizerControlSummary[];
  readonly sourceControls: readonly CustomizerControlSummary[];
}

export interface SynthesizedTextControlSpec {
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly maxLines?: number;
  readonly inputMode?: "text" | "numeric";
}

export type CustomizerSemanticDecision =
  | { readonly action: "remove_customizer" }
  | { readonly action: "keep_current" }
  | { readonly action: "restore_source" }
  | { readonly action: "mark_error" }
  | {
      readonly action: "compile_controls";
      readonly baseFrom?: "current" | "source" | "none";
      readonly keepControlIds?: readonly string[];
      readonly synthesizedTextInputs?: readonly SynthesizedTextControlSpec[];
    };

export interface CustomizerSemanticAssessment {
  readonly mainImageId?: string;
  readonly hasVisibleCustomizationEvidence: boolean;
  readonly imageObservation: string;
  readonly reason: string;
  readonly confidence: number;
  readonly sourceEvidence: readonly string[];
  readonly optionRoles?: readonly OptionRole[];
  readonly decision: CustomizerSemanticDecision;
}

function summarizeControls(form: ProductCustomization | null): readonly CustomizerControlSummary[] {
  if (!isRecord(form)) return [];
  const items: CustomizerControlSummary[] = [];
  for (const [arrayKey, kind] of [
    ["textInputs", "text"],
    ["imageInputs", "image"],
    ["optionGroups", "option"],
    ["fontGroups", "font"],
    ["colorGroups", "color"],
  ] as const) {
    const entries = Array.isArray(form[arrayKey]) ? form[arrayKey] : [];
    for (const entry of entries) {
      if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.label !== "string") continue;
      const options = Array.isArray(entry.options) ? entry.options.filter(isRecord) : undefined;
      const labels = options
        ?.map(opt => (typeof opt.label === "string" ? opt.label.trim() : ""))
        .filter(Boolean);
      items.push({
        id: entry.id,
        kind,
        label: entry.label,
        required: Boolean(entry.required),
        ...(labels && labels.length > 0
          ? { choicesCount: labels.length, choiceSample: labels.slice(0, 8) }
          : {}),
      });
    }
  }
  return items;
}

export function buildCustomizerControlDigest(job: GptSeoJob): CustomizerControlDigest | undefined {
  const audit = snapshot(job);
  if (!audit) return undefined;
  const original = job.execution.originalSnapshot;
  const { personal, unresolved, optionalExtras } = profileOptionEvidence(isRecord(original) && original.crawlerUseProductProfiles
    ? audit.source ?? audit.current : null);
  return {
    version: CUSTOMIZER_AUDIT_VERSION,
    sourceHash: audit.sourceHash,
    firstImageId: audit.imageIds[0] ?? "",
    hasCurrentJson: audit.current !== null,
    hasSourceJson: audit.source !== null,
    hasPurchasedDesignForm: hasPurchasedDesignForm(audit.current),
    currentControls: summarizeControls(audit.current),
    ...(isRecord(original) && original.crawlerUseProductProfiles ? {
      sizeBranches: describeSizeBranches(audit.source ?? audit.current),
      optionBranches: describeOptionBranches(audit.source ?? audit.current),
    } : {}),
    sourceControls: [...summarizeControls(audit.source), ...summarizeControls({ optionGroups: personal })],
    ...(optionalExtras.length ? { optionalExtras: summarizeControls({ optionGroups: optionalExtras }) } : {}),
    ...(unresolved.length ? { unresolvedOptions: summarizeControls({ optionGroups: unresolved }) } : {}),
  };
}

function buildCompiledTargetCustomization(
  audit: CustomizerAuditSnapshot,
  decision: Extract<CustomizerSemanticDecision, { readonly action: "compile_controls" }>,
): ProductCustomization {
  const baseline = decision.baseFrom === "source"
    ? audit.source
    : decision.baseFrom === "none"
      ? null
      : (audit.current ?? audit.source);
  const baselineRecord = isRecord(baseline) ? baseline : {};
  const keepIds = new Set(decision.keepControlIds ?? []);
  const synthesizedIds = new Set((decision.synthesizedTextInputs ?? []).map(item => item.id));

  const pickControls = (arrayKey: string, componentType: string): Record<string, unknown>[] => {
    const primary = isRecord(baseline) && Array.isArray(baseline[arrayKey]) ? baseline[arrayKey] as unknown[] : [];
    const fallbackBase = baseline === audit.current ? audit.source : audit.current;
    const secondary = isRecord(fallbackBase) && Array.isArray(fallbackBase[arrayKey]) ? fallbackBase[arrayKey] as unknown[] : [];
    const combined = [...primary, ...secondary];
    const seen = new Set<string>();
    const picked: Record<string, unknown>[] = [];
    for (const raw of combined) {
      if (!isRecord(raw) || typeof raw.id !== "string" || !keepIds.has(raw.id) || seen.has(raw.id) || synthesizedIds.has(raw.id)) {
        continue;
      }
      seen.add(raw.id);
      picked.push({
        ...JSON.parse(JSON.stringify(raw)) as Record<string, unknown>,
        type: componentType,
        required: typeof raw.required === "boolean" ? raw.required : false,
      });
    }
    return picked;
  };

  const keptTextInputs = pickControls("textInputs", "TextInputComponent");
  const synthesizedTextInputs = (decision.synthesizedTextInputs ?? []).map(spec => ({
    id: spec.id.trim(),
    type: "TextInputComponent",
    label: spec.label.trim(),
    required: spec.required,
    minLength: spec.minLength ?? (spec.required ? 1 : 0),
    maxLength: spec.maxLength ?? (spec.inputMode === "numeric" ? 4 : 50),
    maxLines: spec.maxLines ?? 1,
    placeholder: "",
    instructions: "",
    ...(spec.inputMode === "numeric" ? { inputMode: "numeric" } : {}),
  }));
  const textInputs = [...keptTextInputs, ...synthesizedTextInputs];
  const optionGroups = pickControls("optionGroups", "OptionChooserComponent");
  const imageInputs = pickControls("imageInputs", "ImageInputComponent");
  const fontGroups = pickControls("fontGroups", "FontChooserComponent");
  const colorGroups = pickControls("colorGroups", "ColorChooserComponent");

  const surfaces = Array.isArray(baselineRecord.surfaces) ? JSON.parse(JSON.stringify(baselineRecord.surfaces)) as unknown[] : [];
  const surfaceIds = new Set(surfaces.map(entry => (isRecord(entry) && typeof entry.id === "string" ? entry.id : "")).filter(Boolean));
  const placements = (Array.isArray(baselineRecord.placements) ? JSON.parse(JSON.stringify(baselineRecord.placements)) as unknown[] : [])
    .filter(entry => isRecord(entry) && typeof entry.id === "string" && typeof entry.surfaceId === "string" && surfaceIds.has(entry.surfaceId));
  const placementIds = new Set(placements.map(entry => (isRecord(entry) ? String(entry.id) : "")));

  const cleanedImageInputs = imageInputs.map(input => {
    if (typeof input.placementId === "string" && !placementIds.has(input.placementId)) {
      const { placementId: _removed, ...rest } = input;
      return rest;
    }
    return input;
  });

  const regexChoices = isRecord(baselineRecord.regexChoices)
    ? JSON.parse(JSON.stringify(baselineRecord.regexChoices)) as Record<string, unknown>
    : {};
  const cleanedTextInputs = textInputs.map((input): Record<string, unknown> => {
    const record: Record<string, unknown> = { ...input };
    if (typeof record.regexChoice === "string" && !isRecord(regexChoices[record.regexChoice])) {
      delete record.regexChoice;
    }
    return record;
  });

  const controlOrder: { type: string; id: string }[] = [];
  const componentTypes: Record<string, string> = {};
  for (const [entries, orderType, componentType] of [
    [optionGroups, "option", "OptionChooserComponent"],
    [cleanedTextInputs, "text", "TextInputComponent"],
    [cleanedImageInputs, "image", "ImageInputComponent"],
    [fontGroups, "font", "FontChooserComponent"],
    [colorGroups, "color", "ColorChooserComponent"],
  ] as const) {
    for (const entry of entries) {
      const id = String(entry.id);
      controlOrder.push({ type: orderType, id });
      componentTypes[id] = componentType;
    }
  }
  if (controlOrder.length === 0) {
    throw new SeoWorkerError("CUSTOMIZER_AUDIT_INVALID");
  }

  const choiceIds = new Set<string>();
  for (const group of [...optionGroups, ...fontGroups, ...colorGroups]) {
    if (Array.isArray(group.options)) {
      for (const option of group.options) {
        if (isRecord(option) && typeof option.id === "string") choiceIds.add(option.id);
      }
    }
  }
  if (isRecord(baselineRecord.pricing) && Array.isArray(baselineRecord.pricing.paidOptionGroups)) {
    for (const group of baselineRecord.pricing.paidOptionGroups) {
      if (isRecord(group) && Array.isArray(group.options)) {
        for (const option of group.options) {
          if (isRecord(option) && typeof option.id === "string") choiceIds.add(option.id);
        }
      }
    }
  }

  const conditionalRules = (Array.isArray(baselineRecord.conditionalRules)
    ? JSON.parse(JSON.stringify(baselineRecord.conditionalRules)) as unknown[]
    : []).filter(rule => {
    if (!isRecord(rule) || typeof rule.ownerComponentId !== "string" || typeof rule.dependentId !== "string") return false;
    if (!(rule.ownerComponentId in componentTypes) || !(rule.dependentId in componentTypes)) return false;
    const matcher = rule.matcher;
    return isRecord(matcher)
      && matcher.matcherType === "ChoiceMatcher"
      && typeof matcher.componentIdentifier === "string"
      && matcher.componentIdentifier in componentTypes
      && Array.isArray(matcher.choiceIds)
      && matcher.choiceIds.every(id => typeof id === "string" && choiceIds.has(id));
  });

  const envelopeFields: Record<string, unknown> = {};
  for (const key of ["source", "product", "pricing", "fingerprint", "shopifyProductId", "productId"] as const) {
    if (key in baselineRecord && baselineRecord[key] !== undefined) {
      envelopeFields[key] = JSON.parse(JSON.stringify(baselineRecord[key])) as unknown;
    }
  }
  const assets = Array.isArray(baselineRecord.assets)
    ? JSON.parse(JSON.stringify(baselineRecord.assets)) as unknown[]
    : [];

  return {
    schemaVersion: 1,
    hasCustomization: true,
    ...envelopeFields,
    surfaces,
    optionGroups,
    textInputs: cleanedTextInputs,
    imageInputs: cleanedImageInputs,
    fontGroups,
    colorGroups,
    placements,
    conditionalRules,
    regexChoices,
    controlOrder,
    componentParent: {},
    componentTypes,
    assets,
  } as unknown as ProductCustomization;
}

export function compileCustomizerGraph(
  job: GptSeoJob,
  assessment: CustomizerSemanticAssessment | undefined,
  profile: boolean | "notebook" | "niv" | ProfileFormContext = false,
): ValidatedCustomizerAudit | undefined {
  const key = typeof profile === "object" ? profile.profileKey
    : profile === true ? COVER_KEY : profile === "notebook" ? NOTEBOOK_KEY : profile === "niv" ? NIV_KEY : undefined;
  const supported = assessment && assessment.confidence >= 0.9 && assessment.sourceEvidence.some(s => s.trim());
  const context = key ? { profileKey: key, optionOrder: typeof profile === "object" ? profile.optionOrder : undefined,
    reviewedSizes: supported
      && assessment.hasVisibleCustomizationEvidence && ["keep_current", "restore_source", "compile_controls"].includes(assessment.decision.action),
    roles: supported ? assessment.optionRoles : undefined } : undefined;
  const audit = snapshot(job);
  const original = job.execution.originalSnapshot;
  if (!audit) {
    if (context && job.execution.source === "amazon" && isRecord(original)) {
      normalizeProfileForm(cloneCustomization(original.customizationAuditSource ?? original.customization), context);
    }
    return undefined;
  }
  if (!assessment) throw new SeoWorkerError("CUSTOMIZER_AUDIT_REQUIRED");
  // Missing MCP input can be repaired on the same lease. An explicit empty
  // list means the worker reviewed the options and could not classify them.
  if (context && assessment.decision.action !== "mark_error") {
    const { unresolved } = profileOptionEvidence(audit.source ?? audit.current, context);
    if (unresolved.length && assessment.optionRoles?.length === 0) throw new Error("PROFILE_PERSONALIZATION_CONFLICT");
    const missing = unresolved.filter(group => assessment.optionRoles?.filter(role => role.id === group.id).length !== 1);
    if (missing.length) throw new SeoWorkerError("CUSTOMIZER_OPTION_ROLES_REQUIRED",
      missing.slice(0, 40).map(group => group.id));
    if (!supported && unresolved.length) throw new Error("PROFILE_PERSONALIZATION_CONFLICT");
  }
  const baseline = context ? normalizeProfileForm(audit.source ?? audit.current, context) : null;
  const firstImageId = audit.imageIds[0] ?? "";
  const action = assessment.decision.action;
  const mappedAction: CustomizerAuditAction = action === "compile_controls" ? "rebuild_customizer" : action;
  const mappedOutcome: CustomizerAuditOutcome = mappedAction === "remove_customizer"
    ? "static"
    : mappedAction === "keep_current"
      ? "valid"
      : mappedAction === "restore_source"
        ? "mismatched"
        : mappedAction === "mark_error"
          ? "error"
          : (audit.current ? "mismatched" : "missing");
  // Validate against the captured hash even when a retry recovers previously hidden controls.
  const controls = context && baseline ? { ...audit, source: baseline, current: baseline } : audit;
  const targetCustomization = action === "compile_controls"
    ? buildCompiledTargetCustomization(controls, assessment.decision)
    : undefined;
  const verified = validateAudit(audit, {
    version: CUSTOMIZER_AUDIT_VERSION,
    sourceHash: audit.sourceHash,
    outcome: mappedOutcome,
    action: mappedAction,
    confidence: assessment.confidence,
    reason: assessment.reason,
    hasVisibleCustomizationEvidence: assessment.hasVisibleCustomizationEvidence,
    imageEvidence: [{ imageId: assessment.mainImageId ?? firstImageId, observation: assessment.imageObservation }],
    sourceEvidence: assessment.sourceEvidence.length > 0 ? assessment.sourceEvidence : [assessment.reason],
    ...(targetCustomization ? { targetCustomization } : {}),
  }, controls);
  if (!context || verified.auditStatus === "error") return verified;
  const isBook = key === NIV_KEY || isNotebookProfile(key);
  const hasBookInputs = isBook && (baseline?.textInputs?.length || baseline?.imageInputs?.length);
  const hasSynthesized = action === "compile_controls" && assessment.decision.synthesizedTextInputs?.length;
  let projected = verified.normalizedCustomization;
  const reviewedBranches = context.reviewedSizes && describeSizeBranches(audit.source ?? audit.current).length > 0;
  if (reviewedBranches && baseline && hasSynthesized) throw new SeoWorkerError("CUSTOMIZER_AUDIT_UNSAFE");
  // A cropped current form can still contain an orphan upload after its paid parent was hidden.
  const removedBranch = audit.source && describeOptionBranches(audit.source).some(branch =>
    !baseline?.optionGroups?.some(group => group.id === branch.selectorId));
  if (action === "keep_current" && removedBranch && key !== NIV_KEY) {
    projected = baseline;
  } else if (reviewedBranches && baseline) {
    projected = baseline;
  } else if (hasBookInputs && !hasSynthesized && (key === NIV_KEY || verified.hasVisibleCustomizationEvidence)) {
    projected = baseline;
  } else if (action === "restore_source" || (action === "keep_current" && key === COVER_KEY)) {
    projected = baseline;
  } else if (verified.hasVisibleCustomizationEvidence && baseline?.optionGroups?.length && projected) {
    // Merge selectors back by id without replacing synthesized inputs or reviving removed seller options.
    const ids = new Set(baseline.optionGroups.map(group => group.id));
    projected = projectFreeOptions({ form: projected, source: baseline,
      include: (group): group is CustomizationOptionGroup => isRecord(group) && ids.has(String(group.id)) });
  }
  projected = normalizeProfileForm(projected, context);
  if (!projected && verified.hasVisibleCustomizationEvidence) throw new SeoWorkerError("CUSTOMIZER_FORM_MISSING");
  if (!projected) return { ...verified, normalizedCustomization: null, verdict: "static", auditStatus: "verified_static" };
  return { ...verified, normalizedCustomization: projected, verdict: "custom", auditStatus: "verified_custom",
    ...(action === "remove_customizer" ? { action: "keep_current", outcome: "valid" } as const : {}) };
}

export function applyCustomizerAudit(product: CrawlProduct, value: unknown): CrawlProduct {
  if (!isRecord(value) || value.version !== CUSTOMIZER_AUDIT_VERSION
    || !("normalizedCustomization" in value)
    || !["verified_static", "verified_custom", "error"].includes(String(value.auditStatus))) return product;
  const normalized = cloneCustomization(value.normalizedCustomization);
  return { ...product, customization: normalized,
    customizerAuditStatus: value.auditStatus as CustomizerAuditStatus };
}
