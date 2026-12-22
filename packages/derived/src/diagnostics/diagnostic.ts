import type { ProjectConnectivityIndex } from "../connectivity-index.js";
import {
  buildCellDiagnosticIndex,
  buildCommittedProjectConnectivityIndex,
} from "../connectivity-index.js";
import { directObjectLocator, type ObjectLocator } from "../object-locator.js";
import type { VisualDiagnostic } from "../visual.js";
import { diagnoseLabelClearance } from "../label-clearance.js";
import { diagnoseVisualQuality } from "../visual.js";
import type {
  CircuitProject,
  DerivedPoint,
  SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";
import { runErcChecks } from "./erc.js";
import { assessImportReference } from "../import-reference.js";

/**
 * Unified diagnostic envelope and aggregation (Net connectivity rationale). Distinct producer domains — schema, spice, erc, routing, visual —
 * share one envelope so the diagnostic UI can group, filter, and navigate them
 * uniformly. Visual observations and electrical ERC never collapse into one
 * "error count": a visual observation is never proof of electrical correctness.
 */

export type DiagnosticDomain =
  "schema" | "spice" | "erc" | "routing" | "visual";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface Diagnostic {
  id: string;
  domain: DiagnosticDomain;
  code: string;
  severity: DiagnosticSeverity;
  confidence: "high" | "medium" | "low";
  gateEligible: boolean;
  message: string;
  primary: ObjectLocator;
  related: readonly ObjectLocator[];
  point?: DerivedPoint;
  parameters: Readonly<Record<string, string | number | boolean>>;
}

export interface DiagnosticDocumentRevision {
  documentId: string;
  revision: number;
}

/**
 * Ephemeral evidence for the current Project only. The stamp lets every
 * consumer prove which Document revisions were evaluated without persisting
 * diagnostics or confusing them with an import/operation report.
 */
export interface LiveDiagnosticSnapshot {
  source: "live";
  projectId: string;
  documentRevisions: readonly DiagnosticDocumentRevision[];
  diagnostics: readonly Diagnostic[];
}

export type DiagnosticPresentationGroup = "actionable" | "observation";

/**
 * Electrical findings and structural gate failures are actionable by default.
 * Non-gating routing/visual heuristics remain available as observations, but
 * must not look like unresolved electrical failures in the default UI.
 */
export function diagnosticPresentationGroup(
  diagnostic: Diagnostic,
): DiagnosticPresentationGroup {
  return (diagnostic.domain === "routing" || diagnostic.domain === "visual") &&
    !diagnostic.gateEligible
    ? "observation"
    : "actionable";
}

const SEVERITY_RANK: Record<DiagnosticSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

const DOMAIN_ORDER: readonly DiagnosticDomain[] = [
  "schema",
  "spice",
  "erc",
  "routing",
  "visual",
];

const ROUTING_VISUAL_CODES = new Set([
  "VISUAL_WIRE_THROUGH_SYMBOL",
  "VISUAL_ROUTE_OVERLAP",
  "VISUAL_TERMINAL_DEPARTURE",
  "VISUAL_SHORT_SEGMENT",
  "VISUAL_AMBIGUOUS_JUNCTION",
]);

function locatorFromIndex(
  index: Pick<ProjectConnectivityIndex, "objectIndex">,
  documentId: string,
  objectId: string,
): ObjectLocator {
  return (
    index.objectIndex.resolve(documentId, objectId) ?? {
      ...directObjectLocator(documentId, "document", documentId),
    }
  );
}

function visualDiagnosticIdentity(visual: VisualDiagnostic): string {
  return JSON.stringify({
    objectIds: visual.objectIds,
    parameters: Object.entries(visual.parameters ?? {}).sort(
      ([left], [right]) => left.localeCompare(right, "en"),
    ),
    point: visual.point ?? null,
    bounds: visual.bounds ?? null,
  });
}

/**
 * Adapt a `VisualDiagnostic` (current document-scoped observation) into the
 * unified envelope as `domain: "visual"`. Its `objectIds` are resolved to
 * `primary`/`related` locators via the project object index.
 */
export function adaptVisualDiagnostic(
  visual: VisualDiagnostic,
  documentId: string,
  index: Pick<ProjectConnectivityIndex, "objectIndex">,
): Diagnostic {
  const [primaryId, ...relatedIds] = visual.objectIds;
  const primary = primaryId
    ? locatorFromIndex(index, documentId, primaryId)
    : directObjectLocator(documentId, "document", documentId);
  const related = relatedIds
    .map((objectId) => locatorFromIndex(index, documentId, objectId))
    .filter(
      (locator): locator is ObjectLocator & { objectId: string } =>
        locator.objectId !== documentId || locator.kind !== "document",
    );
  return {
    id: `visual:${documentId}:${visual.code}:${visualDiagnosticIdentity(visual)}`,
    domain: ROUTING_VISUAL_CODES.has(visual.code) ? "routing" : "visual",
    code: visual.code,
    severity: visual.severity,
    confidence: visual.confidence,
    gateEligible: visual.gateEligible,
    message: visual.message,
    primary,
    related,
    ...(visual.point ? { point: visual.point } : {}),
    parameters: visual.parameters ?? {},
  };
}

/** Merge diagnostic groups from distinct producers into one deterministically sorted list. */
export function mergeDiagnostics(
  ...groups: readonly (readonly Diagnostic[])[]
): readonly Diagnostic[] {
  return groups
    .flat()
    .sort(
      (left, right) =>
        DOMAIN_ORDER.indexOf(left.domain) -
          DOMAIN_ORDER.indexOf(right.domain) ||
        SEVERITY_RANK[left.severity] - SEVERITY_RANK[right.severity] ||
        left.primary.documentId.localeCompare(right.primary.documentId, "en") ||
        left.code.localeCompare(right.code, "en") ||
        left.primary.objectId.localeCompare(right.primary.objectId, "en"),
    );
}

/** Select producers before executing them. Omission keeps the full Agent contract. */
export interface DiagnosticDomainOptions {
  domains?: readonly ("erc" | "visual")[];
}

/** Collect raw visual evidence once so canvas markers need no second check. */
export function collectProjectDiagnosticEvidence(
  project: CircuitProject,
  resolver: SymbolResolver,
  index = buildCommittedProjectConnectivityIndex(project, resolver),
  options: DiagnosticDomainOptions = {},
) {
  return collectDiagnosticEvidence(project, resolver, index, options);
}

/** A Cell's findings may depend on definitions and callers elsewhere in its Project. */
export function diagnoseCell(
  project: CircuitProject,
  document: SchematicDocument,
  resolver: SymbolResolver,
): readonly Diagnostic[] {
  const index = buildCellDiagnosticIndex(document, resolver, "committed");
  return collectDiagnosticEvidence(project, resolver, index, {}, document)
    .diagnostics;
}

function collectDiagnosticEvidence(
  project: CircuitProject,
  resolver: SymbolResolver,
  index: Pick<ProjectConnectivityIndex, "documents" | "objectIndex">,
  options: DiagnosticDomainOptions,
  target?: SchematicDocument,
): {
  diagnostics: readonly Diagnostic[];
  visualByDocument: ReadonlyMap<string, readonly VisualDiagnostic[]>;
} {
  const wanted = options.domains ?? (["erc", "visual"] as const);
  const documents = target ? [target] : project.documents;
  const visualByDocument = new Map<string, readonly VisualDiagnostic[]>();
  const visual = (wanted.includes("visual") ? documents : []).flatMap(
    (document) => {
      const documentIndex = index.documents.get(document.id);
      const quality = diagnoseVisualQuality(document, resolver, {
        ...(documentIndex
          ? {
              routingGeometry: documentIndex.routingGeometry,
              contactEvidence: documentIndex.contactEvidence,
              spatialIndex: documentIndex.spatialIndex,
              logicalNetResolution: documentIndex.logicalNetResolution,
              endpointConnections: documentIndex.endpointConnections,
            }
          : {}),
      });
      // Labels and notes a wire or a part runs through. The Agent asks for
      // one Cell and adds these itself.
      const findings = target
        ? quality
        : [...quality, ...diagnoseLabelClearance(document, resolver)];
      visualByDocument.set(document.id, findings);
      return findings.map((diagnostic) =>
        adaptVisualDiagnostic(diagnostic, document.id, index),
      );
    },
  );
  return {
    diagnostics: mergeDiagnostics(
      wanted.includes("erc")
        ? runErcChecks(project, index, resolver, target)
        : [],
      wanted.includes("visual")
        ? documents.flatMap((document) =>
            assessImportReference(
              document,
              resolver,
              index.documents.get(document.id),
            ).issues.map((issue, ordinal): Diagnostic => ({
              id: `import-reference:${document.id}:${issue.code}:${ordinal}`,
              domain: "routing",
              code: issue.code,
              severity:
                issue.code === "IMPORT_REFERENCE_UNAVAILABLE" ||
                issue.code === "IMPORT_REFERENCE_UNPLACED"
                  ? "info"
                  : "warning",
              confidence: "high",
              gateEligible: false,
              message: issue.message,
              primary:
                issue.instanceIds[0] &&
                document.instances.some((i) => i.id === issue.instanceIds[0])
                  ? directObjectLocator(
                      document.id,
                      "instance",
                      issue.instanceIds[0],
                    )
                  : directObjectLocator(document.id, "document", document.id),
              related: [],
              parameters: { comparisonScope: "cell-definition" },
            })),
          )
        : [],
      visual,
    ),
    visualByDocument,
  };
}

/** Canonical Project diagnostic evidence consumed by the GUI and Agent API. */
export function diagnoseProject(
  project: CircuitProject,
  resolver: SymbolResolver,
  index = buildCommittedProjectConnectivityIndex(project, resolver),
  options: DiagnosticDomainOptions = {},
): readonly Diagnostic[] {
  return collectProjectDiagnosticEvidence(project, resolver, index, options)
    .diagnostics;
}

/**
 * Build one revision-stamped, non-persisted snapshot of current evidence.
 * @internal Tests read a Project's diagnostics through it.
 */
export function diagnoseProjectSnapshot(
  project: CircuitProject,
  resolver: SymbolResolver,
  index = buildCommittedProjectConnectivityIndex(project, resolver),
  options: DiagnosticDomainOptions = {},
): LiveDiagnosticSnapshot {
  return {
    source: "live",
    projectId: project.id,
    documentRevisions: project.documents
      .map((document) => ({
        documentId: document.id,
        revision: document.revision,
      }))
      .sort((left, right) =>
        left.documentId.localeCompare(right.documentId, "en"),
      ),
    diagnostics: diagnoseProject(project, resolver, index, options),
  };
}
