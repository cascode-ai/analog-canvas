import { CheckExecutionSchema } from "@icm/simulation-service";
import {
  NETLIST_PROFILE_IDS,
  MAX_PROJECT_NAME_LENGTH,
  ProjectWriteNameSchema,
} from "@icm/model";
import {
  AgentComponentLibraryActionSchema,
  AgentComponentLibraryResultSchema,
} from "./component-resource.js";
import { z } from "zod";

import { lazyJsonSchema } from "./lazy-json-schema.js";

import { AGENT_API_VERSION } from "./schema.js";

const StableIdSchema = z.string().min(1).max(256);
const ProjectRequestBaseSchema = z.strictObject({
  apiVersion: z.literal(AGENT_API_VERSION),
  requestId: StableIdSchema,
});
// Matches the Gallery's 2 MiB byte ceiling while allowing its complete UTF-8
// Project Code to cross this character-counted schema boundary.
const ProjectTextSchema = z.string().max(2_200_000);
const NetlistFormatSchema = z.enum(["spice", "spectre"]);
const NetlistNamingProfileSchema = z.enum(["native", "cadence-bang"]);
const NetlistPortCaseSchema = z.enum(["lower", "upper"]);
/** An issue's reasons, as Review names them; the last two are community's. */
export const GALLERY_FEEDBACK_FLAGS = [
  "wrong",
  "netlist",
  "loose",
  "ugly",
  "overlap",
  "wiring",
  "incomplete",
  "other",
  "simple",
  "duplicate",
] as const;
/** Export as if this Process were applied, as the Netlist panel's Process does; the Project is unchanged. */
export const NetlistProcessSchema = z.enum(
  NETLIST_PROFILE_IDS.filter((id) => id !== "custom"),
);
export const AgentGallerySearch = z.strictObject({
  query: z
    .string()
    .max(200)
    .optional()
    .describe("All words across public metadata. Example: sky130 OTA ac ugf"),
  fields: z
    .array(
      z.enum([
        "name",
        "description",
        "author",
        "tags",
        "process",
        "devices",
        "analyses",
        "measurements",
      ]),
    )
    .min(1)
    .max(8)
    .optional()
    .describe(
      "Restrict matching to these fields. Technical identifiers match on boundaries.",
    ),
  tier: z.enum(["verified", "netlist", "all", "auto"]).optional(),
  order: z
    .enum(["newest", "oldest", "parts", "fewest", "likes", "random"])
    .optional(),
  seed: z
    .string()
    .regex(/^[a-z0-9]{1,16}$/u)
    .optional(),
  source: z.string().min(1).max(80).optional(),
  author: z.string().min(1).max(120).optional(),
  ownerUserId: z.string().min(1).max(256).optional(),
  ai: z.enum(["ai", "human", "dataset"]).optional(),
  parts: z.array(z.string().min(1).max(32)).max(16).optional(),
  subcomponents: z.enum(["only", "hide"]).optional(),
  withoutReference: z.boolean().optional(),
  liked: z.boolean().optional(),
  attention: z.boolean().optional(),
  attentionKind: z.string().max(120).optional(),
  tags: z.array(z.string().min(1).max(32)).max(256).optional(),
  netlistable: z.boolean().optional(),
  sim: z.boolean().optional(),
});
const GalleryEntryStatusSchema = z.enum(["public", "rejected", "recycled"]);
/**
 * A Gallery entry's fields an Agent may set, at the Gallery's own limits
 * (worker/gallery-store.ts), which checks them again; the MCP tool takes the
 * same. No AI mark: what an Agent publishes or updates is marked AI, and
 * only its author changes that, in the Editor (#1415).
 */
export const AgentGalleryEntryFields = z.strictObject({
  shareLatestRun: z.boolean().optional(),
  publicSimulation: z.boolean().optional(),
  simulationFolderIds: z.array(StableIdSchema).min(1).max(64).optional(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(1000).optional(),
  /** Canonicalized by the Gallery, kept as typed or dropped; never refused (#2756). */
  tags: z.array(z.string().max(256)).max(64).optional(),
}).shape;
const CopyPlacementResultSchema = z.strictObject({
  structureRevision: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  instanceIds: z.array(StableIdSchema),
  importedDocumentIds: z.array(StableIdSchema),
  importedFileIds: z.array(StableIdSchema),
  mapping: z.strictObject({
    objects: z.record(z.string(), z.record(z.string(), z.string())),
    cells: z.record(z.string(), z.string()),
    files: z.record(z.string(), z.string()),
  }),
});

export const AgentWorkspaceActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("list"),
    includeReview: z
      .boolean()
      .optional()
      .describe(
        "Include the live Canvas and active Cell identity for image review.",
      ),
  }),
  z.strictObject({
    action: z.literal("activate"),
    workspaceId: StableIdSchema,
  }),
  z.strictObject({
    action: z.literal("open"),
    cloudProjectId: StableIdSchema,
    background: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("save"), asNew: z.boolean().optional() }),
  // A blank working copy, as the tab strip's + opens one.
  z.strictObject({
    action: z.literal("new"),
    name: ProjectWriteNameSchema.optional(),
    background: z.boolean().optional(),
  }),
  // The Project's own name; Cells keep theirs. Defaults to the bound copy.
  z.strictObject({
    action: z.literal("rename"),
    // A whitespace-only rename reaches the Editor so existing clients receive
    // its recoverable INVALID_REQUEST response and keep their current Project.
    name: ProjectWriteNameSchema.or(
      z.string().regex(/^\s+$/u).max(MAX_PROJECT_NAME_LENGTH),
    ),
    workspaceId: StableIdSchema.optional(),
  }),
  z.strictObject({
    action: z.literal("copy"),
    sourceWorkspaceId: StableIdSchema,
    sourceDocumentId: StableIdSchema,
    sourceRevision: z.number().int().nonnegative(),
    sourceStructureRevision: z.number().int().nonnegative(),
    targetWorkspaceId: StableIdSchema,
    targetDocumentId: StableIdSchema,
    expectedStructureRevision: z.number().int().nonnegative(),
    expectedRevision: z.number().int().nonnegative(),
    offset: z.strictObject({ x: z.number().finite(), y: z.number().finite() }),
    selection: z
      .strictObject({
        instanceIds: z.array(StableIdSchema),
        draftingIds: z.array(StableIdSchema),
        routeIds: z.array(StableIdSchema),
        junctionIds: z.array(StableIdSchema),
        annotationIds: z.array(StableIdSchema),
      })
      .optional(),
  }),
]);

/**
 * Cross-Project Cell reuse stays a sibling resource because its source is the
 * signed-in user's Cloud Project shelf, not the live Circuit snapshot. The
 * imported result is still committed through the ordinary Project transaction
 * boundary and becomes an independent project-local Cell closure.
 */
export const AgentProjectResourceRequestSchema = z.discriminatedUnion(
  "operation",
  [
    ProjectRequestBaseSchema.extend({
      operation: z.literal("components"),
      request: AgentComponentLibraryActionSchema,
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("workspace"),
      request: AgentWorkspaceActionSchema,
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("list-projects"),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("list-cells"),
      cloudProjectId: StableIdSchema,
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("import-cell"),
      cloudProjectId: StableIdSchema,
      sourceDocumentId: StableIdSchema,
      expectedStructureRevision: z.number().int().nonnegative(),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("insert-gallery-entry"),
      galleryEntryId: StableIdSchema,
      sourceDocumentId: StableIdSchema.optional(),
      targetDocumentId: StableIdSchema,
      expectedRevision: z.number().int().nonnegative(),
      expectedStructureRevision: z.number().int().nonnegative(),
      position: z.strictObject({
        x: z.number().finite(),
        y: z.number().finite(),
      }),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("list-gallery"),
      ...AgentGallerySearch.shape,
      includeDiscovery: z.boolean().optional(),
      includeSimulation: z.boolean().optional(),
      includeRights: z.boolean().optional(),
      cursor: z.string().min(1).max(2_048).optional(),
      limit: z.number().int().min(1).max(60).optional(),
      // Signed in as an AI account: every AI account's entries, hidden ones
      // included with their status and reason, `status` narrowing them
      // (#1540). A person's entries are never listed there.
      scope: z.literal("ai-seats").optional(),
      status: GalleryEntryStatusSchema.optional(),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("read-gallery-entry"),
      publicCard: z.boolean().optional(),
      includeLineage: z.boolean().optional(),
      includeSimulation: z.boolean().optional(),
      includeRights: z.boolean().optional(),
      galleryEntryId: StableIdSchema,
      netlistFormat: NetlistFormatSchema.nullable().optional(),
      namingProfile: NetlistNamingProfileSchema.optional(),
      portCase: NetlistPortCaseSchema.optional(),
      // The top Cell's figure, drawn by the same exporter as a file export.
      render: z.enum(["svg", "png"]).optional(),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("read-gallery-entries"),
      includeLineage: z.boolean().optional(),
      includeSimulation: z.boolean().optional(),
      includeRights: z.boolean().optional(),
      galleryEntryIds: z.array(StableIdSchema).min(1).max(12),
      netlistFormat: NetlistFormatSchema.nullable().optional(),
      namingProfile: NetlistNamingProfileSchema.optional(),
      portCase: NetlistPortCaseSchema.optional(),
    }),
    // The bound working copy, published as the signed-in Editor account, as
    // the Editor's Publish to Gallery does it.
    ProjectRequestBaseSchema.extend({
      operation: z.literal("publish-gallery-entry"),
      ...AgentGalleryEntryFields,
    }),
    // Defaults to the entry the working copy was published as or opened from;
    // fields left out keep the entry's current ones.
    ProjectRequestBaseSchema.extend({
      operation: z.literal("update-gallery-entry"),
      galleryEntryId: StableIdSchema.optional(),
      ...AgentGalleryEntryFields,
      // An AI account takes over another AI account's entry as this update
      // lands (#1499); a person's entry is never taken over.
      takeOver: z.boolean().optional(),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("read-gallery-revision"),
      galleryEntryId: StableIdSchema,
      revisionId: StableIdSchema,
    }),
    // What was said about an entry, as its opened card and Review list it.
    ProjectRequestBaseSchema.extend({
      operation: z.literal("read-gallery-feedback"),
      galleryEntryId: StableIdSchema,
    }),
    // A comment or an issue on the entry's current version, or a reply to
    // one message, as the Editor account; never a pass or a resolution.
    ProjectRequestBaseSchema.extend({
      operation: z.literal("post-gallery-feedback"),
      galleryEntryId: StableIdSchema,
      kind: z.enum(["comment", "issue"]).optional(),
      note: z.string().min(1).max(1_000),
      flags: z.array(z.enum(GALLERY_FEEDBACK_FLAGS)).max(10).optional(),
      /** A device on the drawing, by its name or instance ID. */
      device: z.string().min(1).max(256).optional(),
      /** A message's ID: answer it instead. */
      replyTo: StableIdSchema.optional(),
      /** The version read; a newer one refuses the post as stale. */
      previewRevision: z.string().min(1).max(256).optional(),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("read-project-code"),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("replace-project-code"),
      projectCode: ProjectTextSchema,
      expectedProjectDigest: z
        .string()
        .regex(/^[0-9a-f]{64}$/u)
        .optional(),
      expectedStructureRevision: z.number().int().nonnegative(),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("read-netlist"),
      format: NetlistFormatSchema.optional(),
      namingProfile: NetlistNamingProfileSchema.optional(),
      portCase: NetlistPortCaseSchema.optional(),
      process: NetlistProcessSchema.optional(),
      /**
       * Write the drawing into the same netlist as RNL comments. The editor's
       * own export mode, available here so a headless workspace can produce
       * an RNL file without a page. The explicit Cell scope includes its dependencies.
       */
      rnl: z.boolean().optional(),
      /** Public Cell-scoped spelling; rootDocumentId remains wire-compatible. */
      documentId: StableIdSchema.optional(),
      rootDocumentId: StableIdSchema.optional(),
    }),
    ProjectRequestBaseSchema.extend({
      operation: z.literal("replace-netlist"),
      netlist: ProjectTextSchema,
      expectedStructureRevision: z.number().int().nonnegative(),
      format: NetlistFormatSchema.optional(),
      namingProfile: NetlistNamingProfileSchema.optional(),
      portCase: NetlistPortCaseSchema.optional(),
      documentId: StableIdSchema.optional(),
      rootDocumentId: StableIdSchema.optional(),
    }),
  ],
);

const AgentCloudProjectSummarySchema = z.strictObject({
  id: StableIdSchema,
  name: z.string().min(1).max(256),
  revision: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
  schemaVersion: z.number().int().positive(),
});

const AgentReusableCellSummarySchema = z.strictObject({
  documentId: StableIdSchema,
  name: z.string().min(1).max(256),
  netlistName: z.string().min(1).max(256).nullable(),
  formalPorts: z.array(
    z.strictObject({
      name: z.string().min(1).max(128),
      direction: z.enum(["input", "output", "inout", "passive"]),
    }),
  ),
});

// Project a public receipt explicitly. Private publisher IDs, evidence
// and request digests never belong in an Agent response.
const contribution = z.object({
  revision: z.string(),
  author: z.string(),
  scope: z.array(z.string()),
  content: z.string(),
  terms: z.string(),
  license: z.string(),
  date: z.string(),
  sourceRevision: z.string().optional(),
  contributors: z.array(z.string()).optional(),
});
const publicRights = contribution.partial().extend({
  mode: z.enum(["legacy", "dataset", "open-circuit"]),
  license: z.string().nullable(),
  originalAuthor: z.string().optional(),
  contributions: z.array(contribution).optional(),
  drawing: contribution.optional(),
  details: contribution.optional(),
  fix: contribution.optional(),
  testbenches: contribution.optional(),
  citation: z.string().optional(),
  exclusions: z.array(z.string()).optional(),
  separate: z
    .array(
      z.object({
        scope: z.string(),
        source: z.string(),
        terms: z.array(z.string()),
        credit: z.string().optional(),
        url: z.string().optional(),
      }),
    )
    .optional(),
  dataset: z.string().optional(),
  source: z.string().optional(),
  credit: z.string().optional(),
});
export const AgentGalleryRevisionSchema = z.strictObject({
  entryId: StableIdSchema,
  revisionId: StableIdSchema,
  status: z.enum([
    "current",
    "previous",
    "pruned",
    "unconfirmed",
    "restricted",
  ]),
  citation: z
    .strictObject({ text: z.string(), bibtex: z.string(), url: z.string() })
    .optional(),
  rights: publicRights.optional(),
  projectText: ProjectTextSchema.optional(),
});
const directLink = z.strictObject({
  entryId: StableIdSchema,
  kind: z.enum(["branch", "cell"]),
  revisionId: z.string(),
});
export const AgentGalleryEntrySummarySchema = z.strictObject({
  revisionId: z.string().optional(),
  sources: z
    .array(
      z.union([
        directLink.extend({ contributor: z.string() }),
        z.strictObject({
          kind: directLink.shape.kind,
          unavailable: z.literal(true),
        }),
      ]),
    )
    .optional(),
  derivatives: z.array(directLink).optional(),
  rights: publicRights.optional(),
  id: StableIdSchema,
  name: z.string().min(1),
  author: z.string(),
  description: z.string(),
  createdAt: z.string(),
  schemaVersion: z.number().int().positive(),
  tags: z.array(z.string()),
  netlistable: z.boolean().optional(),
  likes: z.number().int().nonnegative().optional(),
  publicSimulation: z.boolean().optional(),
  simVerified: z.boolean().optional(),
  card: z
    .strictObject({
      source: z.enum(["target", "measured", "author"]),
      metrics: z.array(z.string()).max(3),
      conditions: z.array(z.string()),
      feature: z.string().optional(),
    })
    .optional(),
  /** The entry's saved AI mark, read only (#1439). */
  aiGenerated: z.boolean().optional(),
  /** Listed with scope ai-seats only: where it stands, and why (#1540). */
  status: GalleryEntryStatusSchema.optional(),
  rejectReason: z.string().optional(),
});

const AgentNetlistDiagnosticSchema = z.strictObject({
  severity: z.enum(["error", "warning", "info"]),
  code: z.string().min(1),
  message: z.string().min(1),
  objectIds: z.array(StableIdSchema),
});

export const AgentNetlistReadSchema = z.strictObject({
  documentId: StableIdSchema.optional(),
  format: NetlistFormatSchema,
  /** True when `text` carries the drawing, written as RNL comments. */
  rnl: z.boolean().optional(),
  status: z.enum(["ready", "blocked"]),
  text: z.string().nullable(),
  diagnostics: z.array(AgentNetlistDiagnosticSchema),
});

/** One independently requested Cell export. */
export const AgentNetlistCellReadSchema = z.strictObject({
  documentId: StableIdSchema,
  format: NetlistFormatSchema,
  status: z.enum(["ready", "blocked"]),
  text: z.string().nullable(),
  diagnostics: z.array(AgentNetlistDiagnosticSchema),
});
export type AgentNetlistCellRead = z.infer<typeof AgentNetlistCellReadSchema>;

/** A drawing as the formal exporter writes it, carried inline. */
export const AgentGalleryFigureSchema = z.strictObject({
  documentId: StableIdSchema,
  mediaType: z.enum(["image/svg+xml", "image/png"]),
  encoding: z.literal("base64"),
  data: z.string().min(4),
  byteLength: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
});
export type AgentGalleryRevision = z.infer<typeof AgentGalleryRevisionSchema>;
export type AgentGalleryFigure = z.infer<typeof AgentGalleryFigureSchema>;

export const AgentGalleryEntryReadSchema = z.strictObject({
  measurement: z
    .object({
      source: z.enum([
        "From description",
        "Design target",
        "Author report",
        "Simulated",
      ]),
      folderId: z.string().optional(),
      folderName: z.string().optional(),
      binding: z.string().optional(),
      conditions: z.array(z.string()),
      status: z.string().optional(),
      checkedAt: z.string().optional(),
      applicability: z.string().optional(),
      readings: z
        .array(
          z.object({
            name: z.string().optional(),
            label: z.string(),
            value: z.string(),
            conditions: z.array(z.string()).optional(),
            method: z.string().optional(),
            unit: z.string().optional(),
            actual: z.number().nullable().optional(),
            expected: z.string().optional(),
            judgment: z.string().optional(),
            revised: z
              .object({ expected: z.string(), judgment: z.string() })
              .optional(),
          }),
        )
        .min(1),
    })
    .optional(),
  simulationCheck: z
    .object({
      applicability: z.enum(["equivalent", "reassessed"]).optional(),
      projectDigest: z.string().optional(),
      testbenchDigest: z.string().optional(),
      status: z.enum(["pass", "fail", "error", "no-testbench"]),
      checkedAt: z.string(),
      rule: z.number(),
      simulator: z.string().nullable(),
      reason: z.string().optional(),
      origin: z.enum(["local", "author"]).optional(),
      folderId: z.string().optional(),
      inputRevision: z.string().optional(),
      folders: z.array(
        z.object({
          name: z.string(),
          status: z.enum(["pass", "fail", "error"]),
          code: z.string().optional(),
          message: z.string().optional(),
          simulator: z.string().optional(),
          execution: CheckExecutionSchema.optional(),
          profileId: z.string().optional(),
          specs: z.array(
            z.object({
              name: z.string(),
              expected: z.string(),
              value: z.number().nullable(),
              unit: z.string(),
              revised: z
                .object({
                  expected: z.string(),
                  judgment: z.enum(["pass", "failed"]),
                })
                .optional(),
              judgment: z.string(),
              reason: z.string().optional(),
            }),
          ),
        }),
      ),
    })
    .nullable()
    .optional(),
  entry: AgentGalleryEntrySummarySchema,
  projectCode: ProjectTextSchema,
  netlist: AgentNetlistReadSchema.nullable(),
});

/** One reply in a feedback conversation. */
const AgentGalleryFeedbackReplySchema = z.strictObject({
  id: StableIdSchema,
  /** The message it answers: the feedback itself or another reply. */
  targetId: StableIdSchema,
  reviewer: z.string(),
  mine: z.boolean(),
  note: z.string(),
  at: z.string(),
  deleted: z.literal(true).optional(),
});

/** A public comment or issue, as the entry's opened card lists it. */
export const AgentGalleryFeedbackItemSchema = z.strictObject({
  id: StableIdSchema,
  number: z.number().int().positive().nullable(),
  kind: z.enum(["comment", "issue"]),
  /** The version it was said about; `current` when that is today's. */
  revision: z.string(),
  current: z.boolean(),
  reviewer: z.string(),
  mine: z.boolean(),
  note: z.string(),
  flags: z.array(z.string()),
  resolved: z.boolean(),
  withdrawn: z.literal(true).optional(),
  deleted: z.literal(true).optional(),
  edited: z.literal(true).optional(),
  /** The device it points at, by name; `boxed` when it boxes a region. */
  device: z.string().optional(),
  boxed: z.literal(true).optional(),
  at: z.string(),
  replies: z.array(AgentGalleryFeedbackReplySchema).optional(),
});
export type AgentGalleryFeedbackItem = z.infer<
  typeof AgentGalleryFeedbackItemSchema
>;

/**
 * Publish's quality advice on the drawing sent (#2619), as the Publish
 * dialog lists it: never a refusal. `findings` lists ERC warnings and labels
 * drawn over wires, parts or labels, with the objects each names.
 */
export const AgentGalleryPublishAdviceSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string(),
  count: z.number().int().positive(),
  examples: z.array(z.string()),
  findings: z
    .array(
      z.strictObject({
        code: z.string().min(1),
        message: z.string(),
        documentId: StableIdSchema,
        objectIds: z.array(z.string()),
        subject: z.string().optional(),
      }),
    )
    .optional(),
});
export type AgentGalleryPublishAdvice = z.infer<
  typeof AgentGalleryPublishAdviceSchema
>;

/**
 * What the Gallery made of one tag a publish or update sent (#2756): its
 * concept's canonical tag, kept as typed, or dropped.
 */
const AgentGalleryTagResolutionSchema = z.union([
  z.strictObject({
    input: z.string(),
    tag: z.string().min(1),
    resolution: z.enum(["canonicalized", "custom"]),
  }),
  z.strictObject({
    input: z.string(),
    resolution: z.literal("dropped"),
    reason: z.enum(["empty", "duplicate", "limit"]),
  }),
]);

const ProjectResponseBaseSchema = z.strictObject({
  apiVersion: z.literal(AGENT_API_VERSION),
  requestId: StableIdSchema,
});

export const AgentProjectResourceResponseSchema = z.union([
  ProjectResponseBaseSchema.extend({
    operation: z.literal("components"),
    ok: z.literal(true),
    result: AgentComponentLibraryResultSchema,
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("workspace"),
    ok: z.literal(true),
    result: z.union([
      z.strictObject({
        action: z.literal("list"),
        activeWorkspaceId: StableIdSchema,
        projects: z.array(
          z.strictObject({
            workspaceId: StableIdSchema,
            projectId: StableIdSchema,
            name: z.string(),
            cloudProjectId: StableIdSchema.nullable(),
            dirty: z.boolean(),
            structureRevision: z.number().int(),
            review: z
              .strictObject({
                workspaceGeneration: StableIdSchema,
                activeDocumentId: StableIdSchema,
                sourceVersion: z
                  .string()
                  .regex(/^[0-9a-f]{64}$/u)
                  .optional(),
              })
              .optional(),
            cells: z.array(
              z.strictObject({
                documentId: StableIdSchema,
                name: z.string(),
                revision: z.number().int(),
              }),
            ),
          }),
        ),
      }),
      z.strictObject({
        action: z.enum(["open", "activate", "new", "rename"]),
        applied: z.boolean(),
        workspaceId: StableIdSchema.optional(),
      }),
      z.strictObject({
        action: z.literal("save"),
        project: AgentCloudProjectSummarySchema,
      }),
      z.strictObject({
        action: z.literal("copy"),
        ...CopyPlacementResultSchema.shape,
      }),
    ]),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("list-projects"),
    ok: z.literal(true),
    projects: z.array(AgentCloudProjectSummarySchema),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("list-cells"),
    ok: z.literal(true),
    project: AgentCloudProjectSummarySchema.pick({
      id: true,
      name: true,
    }),
    cells: z.array(AgentReusableCellSummarySchema),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("import-cell"),
    ok: z.literal(true),
    status: z.enum(["imported", "already-imported"]),
    rootDocumentId: StableIdSchema,
    importedDocumentIds: z.array(StableIdSchema),
    structureRevision: z.number().int().nonnegative(),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("insert-gallery-entry"),
    ok: z.literal(true),
    galleryEntryId: StableIdSchema,
    sourceDocumentId: StableIdSchema,
    targetDocumentId: StableIdSchema,
    ...CopyPlacementResultSchema.shape,
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("list-gallery"),
    ok: z.literal(true),
    entries: z.array(
      AgentGalleryEntrySummarySchema.extend({
        process: z.array(z.string()).optional(),
        devices: z.array(z.string()).optional(),
        analyses: z.array(z.string()).optional(),
        measurements: z.array(z.string()).optional(),
        publicationRevision: z.number().int().optional(),
        hasSimulationMaterials: z.boolean().optional(),
      }),
    ),
    nextCursor: z.string().nullable(),
    total: z.number().int().nonnegative().nullable(),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("read-gallery-entry"),
    ok: z.literal(true),
    ...AgentGalleryEntryReadSchema.shape,
    figure: AgentGalleryFigureSchema.optional(),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("read-gallery-entries"),
    ok: z.literal(true),
    entries: z.array(AgentGalleryEntryReadSchema),
    remainingEntryIds: z.array(StableIdSchema),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.enum(["publish-gallery-entry", "update-gallery-entry"]),
    ok: z.literal(true),
    galleryEntryId: StableIdSchema,
    /** The entry's address in the Editor, such as `/g/<id>`. */
    url: z.string().min(1),
    previewRevision: z.string().min(1).optional(),
    advice: z.array(AgentGalleryPublishAdviceSchema).optional(),
    /** For an adapter that reads it; absent when the tags were not written. */
    tagResolutions: z.array(AgentGalleryTagResolutionSchema).optional(),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("read-gallery-revision"),
    ok: z.literal(true),
    ...AgentGalleryRevisionSchema.shape,
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("read-gallery-feedback"),
    ok: z.literal(true),
    galleryEntryId: StableIdSchema,
    previewRevision: z.string(),
    /** Open issues first, then by number; earlier versions' last. */
    items: z.array(AgentGalleryFeedbackItemSchema),
    /** Where Review shows it, with every place it points at. */
    url: z.string().min(1),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("post-gallery-feedback"),
    ok: z.literal(true),
    galleryEntryId: StableIdSchema,
    previewRevision: z.string(),
    /** The new comment's, issue's or reply's ID. */
    feedbackId: StableIdSchema,
    /** The conversation's number on the entry. */
    number: z.number().int().positive().nullable(),
    url: z.string().min(1),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("read-project-code"),
    ok: z.literal(true),
    projectCode: ProjectTextSchema,
    structureRevision: z.number().int().nonnegative(),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("replace-project-code"),
    ok: z.literal(true),
    applied: z.boolean(),
    structureRevision: z.number().int().nonnegative(),
    activeDocumentId: StableIdSchema,
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("read-netlist"),
    ok: z.literal(true),
    structureRevision: z.number().int().nonnegative(),
    netlist: AgentNetlistReadSchema,
    cells: z.array(AgentNetlistCellReadSchema),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.literal("replace-netlist"),
    ok: z.literal(true),
    applied: z.boolean(),
    structureRevision: z.number().int().nonnegative(),
  }),
  ProjectResponseBaseSchema.extend({
    operation: z.enum([
      "components",
      "workspace",
      "list-projects",
      "list-cells",
      "import-cell",
      "list-gallery",
      "read-gallery-entry",
      "read-gallery-entries",
      "insert-gallery-entry",
      "publish-gallery-entry",
      "update-gallery-entry",
      "read-gallery-revision",
      "read-gallery-feedback",
      "post-gallery-feedback",
      "read-project-code",
      "replace-project-code",
      "read-netlist",
      "replace-netlist",
      "error",
    ]),
    ok: z.literal(false),
    error: z.strictObject({
      code: z.string().min(1),
      message: z.string().min(1),
      recovery: z.enum(["sign-in", "refresh", "fix-input", "retry"]),
      component: z
        .strictObject({ id: z.string(), revision: z.number().int().positive() })
        .optional(),
    }),
  }),
]);

export const agentProjectResourceRequestJsonSchema = lazyJsonSchema(
  AgentProjectResourceRequestSchema,
);
export const agentProjectResourceResponseJsonSchema = lazyJsonSchema(
  AgentProjectResourceResponseSchema,
);

export function parseAgentProjectResourceRequest(
  input: unknown,
): { success: true; data: AgentProjectResourceRequest } | { success: false } {
  const parsed = AgentProjectResourceRequestSchema.safeParse(input);
  return parsed.success
    ? { success: true, data: parsed.data }
    : { success: false };
}

export type AgentProjectResourceRequest = z.infer<
  typeof AgentProjectResourceRequestSchema
>;
export type AgentProjectResourceResponse = z.infer<
  typeof AgentProjectResourceResponseSchema
>;
export type AgentGalleryEntrySummary = z.infer<
  typeof AgentGalleryEntrySummarySchema
>;
export type AgentGalleryEntryRead = z.infer<typeof AgentGalleryEntryReadSchema>;
export type AgentNetlistRead = z.infer<typeof AgentNetlistReadSchema>;
