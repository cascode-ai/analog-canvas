import {
  diagnoseAmbiguousJunctions,
  diagnoseCell,
  diagnoseVisualQuality,
  diagnoseLabelClearance,
} from "@icm/derived";
import { deviceDescriptor, drawnSwitchControl } from "@icm/devices";
import { createDesignNetlistExport } from "@icm/netlist";
import type { Diagnostic, ObjectLocator, VisualDiagnostic } from "@icm/derived";
import {
  isFrozenSnapshot,
  scalarCellTerminals,
  type CircuitProject,
  type SchematicDocument,
} from "@icm/model";
import type { SymbolResolver } from "@icm/symbols";

import type { AgentDiagnostic } from "./schema.js";

function locatorWithoutSource({
  sourceRef: _sourceRef,
  ...locator
}: ObjectLocator) {
  return {
    ...locator,
    hierarchyPath: locator.hierarchyPath.map((frame) => ({ ...frame })),
  };
}

function diagnosticObjectIds(diagnostic: Diagnostic): string[] {
  return [diagnostic.primary, ...diagnostic.related]
    .map((locator) => locator.objectId)
    .filter((id, index, ids) => ids.indexOf(id) === index);
}

export function agentVisualDiagnostics(
  document: SchematicDocument,
  resolver: SymbolResolver,
): AgentDiagnostic[] {
  return [
    ...diagnoseVisualQuality(document, resolver),
    ...diagnoseLabelClearance(document, resolver),
  ].map((item) => agentVisualDiagnostic(item, document.revision));
}

function agentVisualDiagnostic(
  item: VisualDiagnostic,
  revision: number,
): AgentDiagnostic {
  return {
    code: item.code,
    severity: item.severity,
    category: item.category,
    confidence: item.confidence,
    gateEligible: item.gateEligible,
    message: item.message,
    objectIds: [...item.objectIds],
    revision,
    ...(item.bounds ? { bounds: item.bounds } : {}),
    ...(item.point ? { point: item.point } : {}),
    ...(item.parameters ? { parameters: { ...item.parameters } } : {}),
  };
}

interface CachedSpiceExportDiagnostics {
  readonly topDocumentId: string;
  readonly rootDocumentId: string;
  readonly componentDefinitions: CircuitProject["componentDefinitions"];
  readonly externalSubcircuitDefinitions: CircuitProject["externalSubcircuitDefinitions"];
  readonly modelSources: CircuitProject["modelSources"];
  readonly source: CircuitProject["source"];
  readonly documentSlices: readonly {
    readonly id: string;
    readonly name: string;
    readonly presentation: SchematicDocument["presentation"];
    readonly instances: SchematicDocument["instances"];
    readonly nets: SchematicDocument["nets"];
    readonly routes: SchematicDocument["routes"];
    readonly junctions: SchematicDocument["junctions"];
    readonly noConnects: SchematicDocument["noConnects"];
    readonly annotations: SchematicDocument["annotations"];
    readonly netlist: SchematicDocument["netlist"];
    readonly mosBulkDefaults: SchematicDocument["mosBulkDefaults"];
    readonly inductorCouplings: SchematicDocument["inductorCouplings"];
    readonly connectivityEvidence: SchematicDocument["connectivityEvidence"];
  }[];
  readonly diagnostics: readonly Omit<AgentDiagnostic, "revision">[];
}

let lastSpiceExportDiagnostics: CachedSpiceExportDiagnostics | undefined;

function sameSpiceRelevantAnnotations(
  project: CircuitProject,
  doc: SchematicDocument,
  before: SchematicDocument["annotations"],
  after: SchematicDocument["annotations"],
): boolean {
  if (before === after) return true;
  const switchIds = new Set(
    doc.instances
      .filter((inst) => {
        const descriptor = deviceDescriptor(inst.symbolId, project);
        return (
          descriptor !== undefined && drawnSwitchControl(descriptor) !== null
        );
      })
      .map((inst) => inst.id),
  );
  const interfaceAnnotationIds = new Set(
    scalarCellTerminals(doc.netlist).flatMap((terminal) =>
      terminal.interfaceAnnotationId ? [terminal.interfaceAnnotationId] : [],
    ),
  );
  if (switchIds.size === 0 && interfaceAnnotationIds.size === 0) return true;
  const relevant = (items: SchematicDocument["annotations"]) =>
    items.filter(
      (ann) =>
        interfaceAnnotationIds.has(ann.id) ||
        (ann.anchor.kind === "object" && switchIds.has(ann.anchor.objectId)),
    );
  const left = relevant(before);
  const right = relevant(after);
  return (
    left.length === right.length &&
    left.every((item, idx) => item === right[idx])
  );
}

function spiceExportDiagnosticsFor(
  project: CircuitProject,
  documentId: string,
  revision: number,
): AgentDiagnostic[] {
  const frozen = isFrozenSnapshot(project);
  const previous = frozen ? lastSpiceExportDiagnostics : undefined;
  if (
    previous &&
    previous.topDocumentId === project.topDocumentId &&
    previous.rootDocumentId === documentId &&
    previous.componentDefinitions === project.componentDefinitions &&
    previous.externalSubcircuitDefinitions ===
      project.externalSubcircuitDefinitions &&
    previous.modelSources === project.modelSources &&
    previous.source === project.source &&
    previous.documentSlices.length === project.documents.length &&
    previous.documentSlices.every((slice, index) => {
      const doc = project.documents[index];
      return (
        doc !== undefined &&
        slice.id === doc.id &&
        slice.name === doc.name &&
        slice.presentation === doc.presentation &&
        slice.instances === doc.instances &&
        slice.nets === doc.nets &&
        slice.routes === doc.routes &&
        slice.junctions === doc.junctions &&
        slice.noConnects === doc.noConnects &&
        sameSpiceRelevantAnnotations(
          project,
          doc,
          slice.annotations,
          doc.annotations,
        ) &&
        slice.netlist === doc.netlist &&
        slice.mosBulkDefaults === doc.mosBulkDefaults &&
        slice.inductorCouplings === doc.inductorCouplings &&
        slice.connectivityEvidence === doc.connectivityEvidence
      );
    })
  ) {
    return previous.diagnostics.map((item) => ({ ...item, revision }));
  }

  const exportResult = createDesignNetlistExport(project, {
    format: "spice",
    rootDocumentId: documentId,
  });
  const baseDiagnostics: Omit<AgentDiagnostic, "revision">[] =
    exportResult.diagnostics.map((item) => {
      const { sourceRef: _sourceRef, ...primary } = item.primary;
      return {
        code: item.code,
        domain: "spice" as const,
        severity: item.severity,
        category: "structural" as const,
        confidence: "high" as const,
        gateEligible: item.gateEligible ?? true,
        message: item.message,
        objectIds: [...item.objectIds],
        primary: {
          ...primary,
          hierarchyPath: primary.hierarchyPath.map((frame) => ({ ...frame })),
        },
        parameters: {
          documentId: item.documentId,
          ...(item.parameter ? { parameter: item.parameter } : {}),
        },
      };
    });
  if (frozen) {
    lastSpiceExportDiagnostics = {
      topDocumentId: project.topDocumentId,
      rootDocumentId: documentId,
      componentDefinitions: project.componentDefinitions,
      externalSubcircuitDefinitions: project.externalSubcircuitDefinitions,
      modelSources: project.modelSources,
      source: project.source,
      documentSlices: project.documents.map((doc) => ({
        id: doc.id,
        name: doc.name,
        presentation: doc.presentation,
        instances: doc.instances,
        nets: doc.nets,
        routes: doc.routes,
        junctions: doc.junctions,
        noConnects: doc.noConnects,
        annotations: doc.annotations,
        netlist: doc.netlist,
        mosBulkDefaults: doc.mosBulkDefaults,
        inductorCouplings: doc.inductorCouplings,
        connectivityEvidence: doc.connectivityEvidence,
      })),
      diagnostics: baseDiagnostics,
    };
  }
  return baseDiagnostics.map((item) => ({ ...item, revision }));
}

export function agentProjectDiagnostics(
  project: CircuitProject,
  resolver: SymbolResolver,
  documentId: string,
  revision: number,
): AgentDiagnostic[] {
  const document = project.documents.find((d) => d.id === documentId);
  if (!document) return [];
  const diagnostics: AgentDiagnostic[] = diagnoseCell(
    project,
    document,
    resolver,
  ).map((diagnostic) => ({
    code: diagnostic.code,
    domain: diagnostic.domain,
    severity: diagnostic.severity,
    confidence: diagnostic.confidence,
    gateEligible: diagnostic.gateEligible,
    message: diagnostic.message,
    objectIds: diagnosticObjectIds(diagnostic),
    primary: locatorWithoutSource(diagnostic.primary),
    related: diagnostic.related.map(locatorWithoutSource),
    revision,
    parameters: { ...diagnostic.parameters },
  }));
  diagnostics.push(
    ...diagnoseLabelClearance(document, resolver).map((item) => ({
      ...item,
      objectIds: [...item.objectIds],
      revision,
    })),
  );
  diagnostics.push(...spiceExportDiagnosticsFor(project, documentId, revision));
  return diagnostics;
}

/**
 * The ambiguous Junctions a change adds (#1257): VISUAL_AMBIGUOUS_JUNCTION
 * findings at points where none sat before. Compared by point, so a Route
 * renamed by a split does not make an existing finding look new.
 */
export function addedAmbiguousJunctions(
  before: SchematicDocument,
  after: SchematicDocument,
  resolver: SymbolResolver,
): AgentDiagnostic[] {
  if (
    !after.junctions.length ||
    !after.routes.length ||
    (before.junctions === after.junctions &&
      before.routes === after.routes &&
      before.instances === after.instances)
  ) {
    return [];
  }
  const ambiguous = (document: SchematicDocument) =>
    diagnoseAmbiguousJunctions(document, resolver).map((finding) =>
      agentVisualDiagnostic(finding, document.revision),
    );
  const at = (item: AgentDiagnostic) =>
    item.point ? `${item.point.x},${item.point.y}` : "";
  const existing = new Set(ambiguous(before).map(at));
  return ambiguous(after).filter((item) => !existing.has(at(item)));
}

export function agentDiagnosticIdentity(diagnostic: AgentDiagnostic): string {
  return JSON.stringify({
    domain: diagnostic.domain ?? null,
    code: diagnostic.code,
    objectIds: diagnostic.objectIds ?? [],
    parameters: diagnostic.parameters ?? {},
  });
}
