import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import * as z from "zod/v4";

import { aiProductProfileDecisionSchema } from "../product-profiles";

import { searchIntentGroupsSchema } from "./auto-seo-tags";
import { galleryOverlaySchema } from "./gallery-overlays";
import {
  compileQueueResumePrompt,
  compileQueueStartPrompt,
  QUEUE_SERVER_INSTRUCTIONS,
  WORKFLOW_CONTRACT_VERSION,
} from "./prompt-compiler";
import type { WorkflowClientMode } from "./prompt-compiler";
import { PreaureumWalletContentError, SeoKeywordConflictError, SeoWorkerError } from "./protocol";
import { MCP_PROTOCOL_VERSION } from "./protocol-handshake";
import type { SeoWorkerRepository } from "./repository";
import type { StepExecutionResult, WorkerWorkflowEngine } from "./workflow-engine";

const identifier = z.string().min(1).max(200);
const shortText = z.string().trim().min(1).max(4000);
const shortTexts = z.array(shortText).max(20);

// Some CLI clients repeat visual notes under extra names. Normalize only those
// aliases before strict validation so a misspelled control field still fails.
function normalizeImageEvidence(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const entry: Record<string, unknown> = { ...value };
  if (typeof entry.observations === "string" &&
      (entry.observation === undefined || entry.observation === entry.observations)) {
    entry.observation = entry.observations;
    delete entry.observations;
  }
  for (const key of ["matSurfaceEvidence", "matSurfaceReason", "visibleDetails", "summary", "description"]) {
    delete entry[key];
  }
  return entry;
}

export const workerAnalysisSchema = z.object({
  physicalProductIdentity: shortText,
  visualEntities: shortText.describe("Required nonempty description of visible design elements and motifs."),
  sceneContext: shortText.describe("Required nonempty description of the actual background and setting, even if plain."),
  identityCandidates: shortTexts,
  excludedSceneEntities: shortTexts,
  confidence: z.number().min(0).max(1),
  reviewRequired: z.boolean(),
  typography: z.object({
    visibleTexts: shortTexts.describe("Every literal word, phrase and number visible on artwork; combine spatially arranged letters into complete words."),
    customizationSampleTexts: shortTexts.describe("Buyer-editable mockup placeholders (names, initials, dates, numbers). Use [] when none."),
    styleSummary: shortText,
  }).strict(),
  shoppingContext: z.object({
    targetAudience: shortTexts,
    suitableOccasions: shortTexts,
    useCases: shortTexts,
    buyerIntentKeywords: shortTexts,
  }).strict(),
  evidence: z.array(z.preprocess(normalizeImageEvidence, z.object({
    imageId: shortText,
    observation: shortText.describe("One nonempty string describing this image, including any surface evidence."),
    matSurface: z.enum(["coir", "regular", "uncertain"]).optional(),
    matchingWallet: z.enum(["visible", "absent", "uncertain"]).optional(),
    notebookSet: z.enum(["visible", "absent", "uncertain"]).optional(),
    overlays: galleryOverlaySchema.optional(),
  }).strict())).min(1),
}).strict();

const synthesizedTextControlSchema = z.object({
  id: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(200),
  required: z.boolean(),
  minLength: z.number().int().min(0).max(500).optional(),
  maxLength: z.number().int().min(1).max(500).optional(),
  maxLines: z.number().int().min(1).max(20).optional(),
  inputMode: z.enum(["text", "numeric"]).optional(),
}).strict();

export const customizerAssessmentSchema = z.object({
  optionRoles: z.array(z.object({
    id: z.string().trim().min(1).max(160),
    role: z.enum(["personalization", "store_option", "service"]),
  }).strict()).max(40).optional(),
  mainImageId: z.string().trim().min(1).max(160).optional().describe("Must equal workspace.firstImageId when supplied."),
  hasVisibleCustomizationEvidence: z.boolean().describe("Main-image (firstImageId) verdict: true for custom, false for static."),
  imageObservation: z.string().trim().min(1).max(2000).describe("Visual cue observed in firstImageId."),
  reason: z.string().trim().min(1).max(2000),
  confidence: z.number().min(0).max(1),
  sourceEvidence: z.array(z.string().trim().min(1).max(500)).max(20),
  decision: z.discriminatedUnion("action", [
    z.object({ action: z.literal("remove_customizer") }).strict(),
    z.object({ action: z.literal("keep_current") }).strict(),
    z.object({ action: z.literal("restore_source") }).strict(),
    z.object({ action: z.literal("mark_error") }).strict(),
    z.object({
      action: z.literal("compile_controls"),
      baseFrom: z.enum(["current", "source", "none"]).optional(),
      keepControlIds: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
      synthesizedTextInputs: z.array(synthesizedTextControlSchema).max(20).optional(),
    }).strict(),
  ]).or(z.literal("keep_current").transform(() => ({ action: "keep_current" as const })))
    .describe('Use an action object, e.g. {"action":"keep_current"}. Preserve the rest of the assessment on retry.'),
}).strict();

const actionableMetafieldEntrySchema = z.object({
  id: z.string().min(1).max(255),
  decision: z.enum(["set", "keep", "missing"]),
  values: z.array(z.string().min(1).max(4000)).max(128),
  imageIds: z.array(z.string().min(1)).max(250),
  variantIds: z.array(z.string().min(1)).max(250),
  reason: z.string().trim().min(1).max(2000),
}).strict();

const draftTaxonomySchema = z.object({
  taxonomyCategoryId: z.string().min(1).max(255),
  reason: z.string().trim().min(1).max(2000),
  actionableMetafields: z.array(actionableMetafieldEntrySchema).max(250),
}).strict();

const draftCollectionSelectionSchema = z.object({
  collectionId: z.string().min(1).max(100),
  evidence: z.object({
    imageIds: z.array(z.string().min(1)).min(1),
    matchBasis: z.enum(["visual_theme", "physical_product"]),
    visualTheme: z.string().trim().min(1).max(1000),
    collectionTheme: z.string().trim().min(1).max(1000),
  }).strict(),
}).strict();

const draftClassificationSchema = z.object({
  collections: z.array(draftCollectionSelectionSchema).min(1).max(25),
  productType: z.string().trim().min(1).max(255).optional(),
  reason: z.string().trim().min(1).max(1000),
  seoTagProfile: z.object({
    product: z.string().trim().min(1).max(80),
    theme: z.string().trim().max(80),
    audience: z.string().trim().max(80),
    occasion: z.string().trim().max(80),
  }).strict(),
}).strict();

export const workerDraftContentSchema = z.object({
  productTitle: z.string().min(1).max(200),
  intro: z.string().min(1),
  bullets: z.array(z.object({ label: z.string().min(1), text: z.string().min(1) }).strict()).min(2).max(5),
  guidance: z.array(z.string().min(1)).optional(),
  closing: z.string().min(1),
  productSeoTitle: z.string().min(1).max(70),
  productSeoDescription: z.string().min(1).max(160),
  aeo_quick_summary: z.string().min(1),
  aeo_faq: z.array(z.object({ question: z.string().min(1), answer: z.string().min(1) }).strict()).min(3).max(5),
}).strict();

export const workerSubmitDraftSchema = z.object({
  keywords: z.object({
    selected: z.array(z.string().trim().min(1).max(120)).min(1).max(10),
    reason: z.string().trim().min(1).max(2000),
  }).strict(),
  taxonomy: draftTaxonomySchema,
  searchIntentGroups: searchIntentGroupsSchema,
  personalization: z.object({
    hasVisibleCustomizationEvidence: z.boolean(),
    reason: z.string().trim().min(1).max(2000),
  }).strict().optional(),
  classification: draftClassificationSchema.optional(),
  draft: workerDraftContentSchema,
  alts: z.record(z.string(), z.string().min(1).max(125)),
}).strict();

const workerPatchDraftSchema = z.object({
  patch: z.object({
    keywords: z.object({
      selected: z.array(z.string().trim().min(1).max(120)).min(1).max(10).optional(),
      reason: z.string().trim().min(1).max(2000).optional(),
    }).strict().optional(),
    taxonomy: z.object({
      taxonomyCategoryId: z.string().min(1).max(255).optional(),
      reason: z.string().trim().min(1).max(2000).optional(),
      actionableMetafields: z.array(actionableMetafieldEntrySchema).max(250).optional(),
    }).strict().optional(),
    searchIntentGroups: searchIntentGroupsSchema.optional(),
    personalization: z.object({
      hasVisibleCustomizationEvidence: z.boolean(),
      reason: z.string().trim().min(1).max(2000),
    }).strict().optional(),
    classification: z.object({
      collections: z.array(draftCollectionSelectionSchema).min(1).max(25).optional(),
      productType: z.string().trim().min(1).max(255).optional(),
      reason: z.string().trim().min(1).max(1000).optional(),
      seoTagProfile: z.object({
        product: z.string().trim().min(1).max(80),
        theme: z.string().trim().max(80),
        audience: z.string().trim().max(80),
        occasion: z.string().trim().max(80),
      }).strict().optional(),
    }).strict().optional(),
    draft: workerDraftContentSchema.partial().optional(),
    alts: z.record(z.string(), z.string().min(1).max(125)).optional(),
  }).strict().optional(),
  blocker: z.object({
    code: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    collectionIds: z.array(z.string().max(100).regex(/^gid:\/\/shopify\/Collection\/\d+$/)).max(3).optional(),
  }).strict().optional(),
}).strict();

export function getWorkerContracts(): {
  readonly version: string;
  readonly protocolVersion: number;
  readonly rules: string;
  readonly submission: z.core.JSONSchema.BaseSchema;
  readonly analysis: z.core.JSONSchema.BaseSchema;
} {
  return {
    version: WORKFLOW_CONTRACT_VERSION,
    protocolVersion: MCP_PROTOCOL_VERSION,
    rules: QUEUE_SERVER_INSTRUCTIONS,
    submission: z.toJSONSchema(workerSubmitDraftSchema),
    analysis: z.toJSONSchema(workerAnalysisSchema),
  };
}

const ERROR_HINTS: Readonly<Record<string, string>> = {
  CLIENT_UPGRADE_REQUIRED: "Connect directly via standard Streamable HTTP MCP or upgrade the Windows Agent to protocol v2.",
  CLIENT_BRIDGE_RETIRED: "FFP Python STDIO bridge is retired; connect Codex or Antigravity directly via Streamable HTTP.",
  IMAGE_VIEW_REQUIRED: "Call job_read_images until remainingImageIds is empty before calling job_analyze_and_research.",
  INVALID_ANALYSIS: "Match evidence to every supplied imageId exactly once. Use nonempty visualEntities, sceneContext, physicalProductIdentity and typography.styleSummary. Include all required arrays. Correct the payload from saved image evidence.",
  GALLERY_CHECK_REQUIRED: "Provide exactly one analysis.evidence entry per imageId including overlays. For clean images set overlays to {tiled:false,regions:[]}.",
  PRODUCT_IDENTITY_AMBIGUOUS: "Inspect error.reasons. Correct grounded fields only from pixels, or report PRODUCT_IDENTITY_AMBIGUOUS via job_patch_draft blocker.",
  PRODUCT_PROFILE_REQUIRED: "Include productProfileDecision classifying the product from original images (with leafBreadcrumb as secondary hint) against workspace.productProfileCatalog.",
  PRODUCT_PROFILE_INVALID: "Verify productProfileDecision.profileKey exists in workspace.productProfileCatalog, confidence >= 0.75, and imageIds match viewed product images.",
  PROFILE_COLLECTION_REQUIRED: "Check the required collection in the store before retrying.",
  NOTEBOOK_SET_UNCERTAIN: "Review the main image for a notebook and pen in the same presentation box before retrying.",
  NIV_EDITION_UNCERTAIN: "Verify the NIV translation and engraving on the book being sold.",
  NIV_ENGRAVING_OPTIONS_UNSUPPORTED: "Review additional paid options outside the engraving profile.",
  PROFILE_PERSONALIZATION_CONFLICT: "Review unsupported charges or conditional personalization for this profile.",
  PREAUREUM_BACKGROUND_UNSUPPORTED: "Review unsupported handbag background options.",
  NEW_PRODUCT_PROFILE_REQUIRED: "Product does not match any configured product profile for this store; operator must add the new product type profile before retrying.",
  PRODUCT_PROFILE_AMBIGUOUS: "Visual evidence and breadcrumb could not disambiguate the store product profile; operator review required.",
  CUSTOMIZER_AUDIT_REQUIRED: 'Retry job_analyze_and_research with the full customizerAssessment citing firstImageId. Use a decision object such as {"action":"keep_current"} and preserve optionRoles.',
  CUSTOMIZER_OPTION_ROLES_REQUIRED: "Retry job_analyze_and_research with the complete assessment. Keep previous optionRoles and add exactly one role for every missing ID in reasons using the source evidence. If the full set cannot be classified safely, submit optionRoles: [].",
  CUSTOMIZER_AUDIT_INVALID: "Verify customizerAssessment confidence, reason, and kept control IDs against customizerDigest.",
  CUSTOMIZER_AUDIT_UNSAFE: "Ensure static designs use remove_customizer and custom designs use valid baseline control IDs or mark_error.",
  CUSTOMIZER_FORM_MISSING: "Neither saved snapshot has editable form controls for this visibly custom design. Report CUSTOMIZER_FORM_MISSING via job_patch_draft blocker.",
  SEO_TITLE_SAME_AS_PRODUCT_TITLE: "Use a distinct productSeoTitle of at most 70 characters naming the product and visible motifs. Preserve other fields and retry the same submission.",
  SEO_DESCRIPTION_POLICY: "Rewrite only the indicated description fields using visible motifs, composition, and aesthetic details via job_patch_draft.",
  SEO_PERSONALIZATION_UNVERIFIED: "Ensure personalization claims align with the verified main-image customizer decision, or remove unsupported claims via job_patch_draft.",
  PREAUREUM_OPTIONAL_WALLET_CONTENT: "Focus keywords, titles, copy, category and search intents on the handbag; mention the wallet only in alt text or allowedFaq.",
  KEYWORD_CONFLICT: "Revise rejectedKeywords using supported product and design evidence, then resubmit. Amazon and Etsy products may share keywords.",
  KEYWORD_REUSE_ALLOWED: "Continue with grounded keywords even if all of them overlap. Submit the draft or patch only the fields needing repair.",
  CLASSIFICATION_REQUIRED: "Include classification with grounded eligibleCollections and seoTagProfile.",
  CLASSIFICATION_COLLECTION_INVALID: "Select distinct exact collectionIds from classificationContext.eligibleCollections.",
  CLASSIFICATION_TAXONOMY_INVALID: "Select an exact leaf taxonomyCategoryId from leafCategories.",
  CATEGORY_METAFIELDS_INVALID: "Provide set/keep/missing with viewed imageIds/variantIds for every field in actionableMetafields.",
  AUTO_SEO_TAGS_INVALID: "Provide 9-50 distinct natural English tags across searchIntentGroups with valid viewed imageIds and no unsupported custom terms.",
  CLASSIFICATION_SEO_TAGS_INVALID: "Provide 9-50 distinct natural English tags across searchIntentGroups consistent with personalizationVerdict.",
  STALE_SOURCE: "Shopify product changed externally; stop mutations for operator reassessment.",
  STALE_LEASE: "Work lease expired or was replaced; claim a fresh workspace to continue.",
  REPAIR_LIMIT_REACHED: "Call job_patch_draft with blocker { code: 'VALIDATION_REPAIR_EXHAUSTED' }.",
};

function renderStepResult(step: StepExecutionResult): CallToolResult {
  const blocks: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(step.envelope) },
  ];
  for (const img of step.images ?? []) {
    blocks.push({
      type: "text",
      text: `Image ${String(img.index)}/${String(img.total)} — imageId: ${img.imageId}${img.isMainImage ? " (MAIN IMAGE / firstImageId)" : ""}`,
    });
    blocks.push({
      type: "image",
      data: img.base64,
      mimeType: img.contentType,
    });
  }
  return { content: blocks };
}

async function executeEngineCall(
  operation: () => Promise<StepExecutionResult | Record<string, unknown>>,
  observe: (code: string) => Promise<void>,
): Promise<CallToolResult> {
  try {
    const output = await operation();
    if ("envelope" in output && typeof output.envelope === "object" && output.envelope !== null) {
      return renderStepResult(output as StepExecutionResult);
    }
    return { content: [{ type: "text", text: JSON.stringify(output) }] };
  } catch (error) {
    const code = error instanceof SeoWorkerError ? error.code : "WORKER_OPERATION_FAILED";
    await observe(code);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: {
              code,
              ...(error instanceof SeoWorkerError && error.reasons ? { reasons: error.reasons } : {}),
              ...(error instanceof PreaureumWalletContentError ? { fields: error.fields } : {}),
              ...(error instanceof SeoKeywordConflictError ? { rejectedKeywords: error.rejectedKeywords } : {}),
              ...(ERROR_HINTS[code] ? { hint: ERROR_HINTS[code] } : {}),
            },
          }),
        },
      ],
    };
  }
}

export interface CreateWorkerMcpServerOptions {
  readonly mode?: WorkflowClientMode;
  readonly assignedWorkToken?: string;
  readonly getTransportRequestId?: () => string | undefined;
}

export function createWorkerMcpServer(
  repository: SeoWorkerRepository,
  engine: WorkerWorkflowEngine,
  token: string,
  options: CreateWorkerMcpServerOptions = {},
): McpServer {
  const mode: WorkflowClientMode = options.mode ?? "interactive";
  const assignedWorkToken = options.assignedWorkToken;
  const resolveOptionalRequestId = (): string | undefined => options.getTransportRequestId?.();
  const safe = (operation: () => Promise<StepExecutionResult | Record<string, unknown>>): Promise<CallToolResult> =>
    executeEngineCall(operation, code => repository.metrics.record(token, code));

  const server = new McpServer(
    { name: "ffp-seo-worker", version: "2.0.0" },
    { instructions: QUEUE_SERVER_INSTRUCTIONS },
  );

  const writeAnnotations = {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  const readAnnotations = {
    ...writeAnnotations,
    readOnlyHint: true,
  };

  if (mode === "seo_cli" && assignedWorkToken) {
    server.registerTool(
      "job_begin",
      {
        description: "Load the assigned product workspace, scoped instructions, and initial batch of original product images.",
        inputSchema: {},
        annotations: readAnnotations,
      },
      () =>
        safe(async () => {
          const { lease } = await repository.resolveWorkToken(token, assignedWorkToken);
          return engine.beginAssignedJob(token, lease);
        }),
    );
  } else {
    server.registerTool(
      "queue_claim_workspace",
      {
        description: "Server-driven entry point: verifies/switches storeId, manages session and run, claims the next ready product, and returns its workspace with original product images.",
        inputSchema: {
          storeId: identifier.optional(),
          targetCount: z.number().int().positive().optional(),
          resumeRunId: identifier.optional(),
          finishCurrentRun: z.boolean().optional(),
        },
        annotations: writeAnnotations,
      },
      input => safe(() => engine.claimWorkspace(token, resolveOptionalRequestId(), input)),
    );

    server.registerPrompt(
      "seo_process_queue",
      {
        title: "Process FFP SEO Queue Drafts",
        description: "Start an isolated-context SEO Queue draft run for a target storeId and product count.",
        argsSchema: {
          storeId: z.string().trim().min(1).max(120).describe("Target Shopify storeId (e.g. jeminise)"),
          targetCount: z.string().trim().regex(/^[1-9]\d{0,2}$/).describe("Positive integer number of products to process (1-999)"),
        },
      },
      ({ storeId, targetCount }) => ({
        description: `Process ${targetCount} SEO Queue product(s) for ${storeId}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: compileQueueStartPrompt(storeId, Number.parseInt(targetCount, 10)),
            },
          },
        ],
      }),
    );

    server.registerPrompt(
      "seo_resume_run",
      {
        title: "Resume FFP SEO Queue Run",
        description: "Resume a previously interrupted SEO Queue runId for a storeId without creating a new run.",
        argsSchema: {
          storeId: z.string().trim().min(1).max(120).describe("Target Shopify storeId"),
          runId: z.string().trim().min(1).max(160).describe("Saved runId to resume"),
        },
      },
      ({ storeId, runId }) => ({
        description: `Resume SEO Queue run ${runId} for ${storeId}`,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: compileQueueResumePrompt(storeId, runId),
            },
          },
        ],
      }),
    );
  }

  const workTokenSchema: z.ZodType<string | undefined> = mode === "seo_cli" && assignedWorkToken
    ? identifier.optional()
    : identifier;

  const resolveWorkTokenArg = (provided?: string): string => {
    const resolved = assignedWorkToken ?? provided;
    if (!resolved) throw new SeoWorkerError("INVALID_WORK_TOKEN");
    return resolved;
  };

  server.registerTool(
    "job_read_images",
    {
      description: "Load the next batch of original product images when workspace.remainingImageIds is non-empty.",
      inputSchema: { workToken: workTokenSchema },
      annotations: readAnnotations,
    },
    input => safe(() => engine.readRemainingImages(token, resolveWorkTokenArg(input.workToken))),
  );

  server.registerTool(
    "job_analyze_and_research",
    {
      description: "Submit grounded visual analysis of all viewed images, main-image customizer assessment (required when customizerDigest is present), 1-5 keywordSeeds, and 1-3 taxonomyQueries. Server runs Google Suggest, corpus screening, and preloads actionable category metafields.",
      inputSchema: {
        workToken: workTokenSchema,
        analysis: workerAnalysisSchema,
        keywordSeeds: z.array(z.string().trim().min(1).max(120)).min(1).max(5),
        taxonomyQueries: z.array(z.string().trim().min(2).max(120)).min(1).max(3),
        customizerAssessment: customizerAssessmentSchema.optional(),
        productProfileDecision: aiProductProfileDecisionSchema.optional(),
      },
      annotations: writeAnnotations,
    },
    input =>
      safe(() =>
        engine.analyzeAndResearch(token, resolveWorkTokenArg(input.workToken), resolveOptionalRequestId(), {
          analysis: input.analysis,
          keywordSeeds: input.keywordSeeds,
          taxonomyQueries: input.taxonomyQueries,
          customizerAssessment: input.customizerAssessment,
          productProfileDecision: input.productProfileDecision,
        }),
      ),
  );

  server.registerTool(
    "job_inspect_category",
    {
      description: "Load actionable category metafields for a leaf taxonomyCategoryId whose metafields were not preloaded in authoringContext.leafCategories.",
      inputSchema: {
        workToken: workTokenSchema,
        taxonomyCategoryId: z.string().min(1).max(255),
      },
      annotations: readAnnotations,
    },
    input => safe(() => engine.inspectCategory(token, resolveWorkTokenArg(input.workToken), input.taxonomyCategoryId)),
  );

  server.registerTool(
    "job_submit_draft",
    {
      description: "Submit grounded keywords, leaf category + actionable metafields, searchIntentGroups, optional crawler classification, SEO/AEO draft and image alts. Server compiles deterministic artifacts and runs synchronous finalization.",
      inputSchema: {
        workToken: workTokenSchema,
        ...workerSubmitDraftSchema.shape,
      },
      annotations: writeAnnotations,
    },
    input => {
      const { workToken, ...draftPayload } = input;
      return safe(() => engine.submitDraft(token, resolveWorkTokenArg(workToken), resolveOptionalRequestId(), draftPayload));
    },
  );

  server.registerTool(
    "job_patch_draft",
    {
      description: "When stage is REPAIR_FIELDS, patch ONLY the fields reported in fieldErrors while preserving all other work, or record an unresolvable product blocker.",
      inputSchema: {
        workToken: workTokenSchema,
        ...workerPatchDraftSchema.shape,
      },
      annotations: writeAnnotations,
    },
    input => {
      const { workToken, ...patchPayload } = input;
      return safe(() => engine.patchDraft(token, resolveWorkTokenArg(workToken), resolveOptionalRequestId(), patchPayload));
    },
  );

  return server;
}
