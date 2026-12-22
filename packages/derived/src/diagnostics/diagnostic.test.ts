import {
  createEmptyProject,
  createRoutePath,
  type CircuitProject,
} from "@icm/model";
import { InMemorySymbolResolver } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { buildProjectConnectivityIndex } from "../connectivity-index.js";
import type { VisualDiagnostic } from "../visual.js";
import { runErcChecks } from "./erc.js";
import {
  adaptVisualDiagnostic,
  diagnoseCell,
  diagnoseProjectSnapshot,
  diagnosticPresentationGroup,
  mergeDiagnostics,
  type Diagnostic,
} from "./diagnostic.js";

const dual = {
  schemaVersion: 1 as const,
  id: "dual",
  name: "Dual",
  viewBox: { x: -20, y: -20, width: 40, height: 40 },
  pins: [
    {
      name: "L",
      role: "passive",
      at: { x: -20, y: 0 },
      direction: "west" as const,
      presentation: { visibility: "visible" as const },
    },
    {
      name: "R",
      role: "passive",
      at: { x: 20, y: 0 },
      direction: "east" as const,
      presentation: { visibility: "visible" as const },
    },
  ],
  primitives: [
    { kind: "line" as const, from: { x: -10, y: 0 }, to: { x: 10, y: 0 } },
  ],
  variants: [],
};

const resolver = new InMemorySymbolResolver([dual]);

function projectWithInstance(): CircuitProject {
  const project = createEmptyProject("d", "D", "doc");
  project.documents[0]!.instances = [
    {
      id: "I1",
      symbolId: "dual",
      placement: {
        position: { x: 0, y: 0 },
        rotation: 0 as const,
        mirror: "none" as const,
      },
    },
  ];
  return project;
}

const shortSegment: VisualDiagnostic = {
  code: "VISUAL_SHORT_SEGMENT",
  severity: "warning",
  category: "observation",
  confidence: "medium",
  gateEligible: false,
  message: "Segment is shorter than the configured minimum",
  objectIds: ["I1"],
  parameters: { length: 2 },
};

describe("diagnostic aggregation", () => {
  it("adapts a route-quality observation with a resolved primary locator", () => {
    const project = projectWithInstance();
    const index = buildProjectConnectivityIndex(project, resolver);
    const diagnostic = adaptVisualDiagnostic(shortSegment, "doc", index);
    expect(diagnostic.domain).toBe("routing");
    expect(diagnostic.code).toBe("VISUAL_SHORT_SEGMENT");
    expect(diagnostic.primary).toEqual({
      documentId: "doc",
      hierarchyPath: [],
      kind: "instance",
      objectId: "I1",
    });
    expect(diagnostic.related).toEqual([]);
  });

  it("keeps ERC and routing diagnostics in distinct domains after merging", () => {
    const project = projectWithInstance();
    const index = buildProjectConnectivityIndex(project, resolver);
    const erc = runErcChecks(project, index, resolver); // unconnected pins -> warnings
    const visual = [adaptVisualDiagnostic(shortSegment, "doc", index)];

    const merged = mergeDiagnostics(erc, visual);
    expect(merged.map((item) => item.domain).sort()).toEqual([
      "erc",
      "erc",
      "routing",
    ]);
    // ERC errors/warnings sort before routing warnings by domain then severity.
    expect(
      merged.findIndex((item) => item.domain === "routing"),
    ).toBeGreaterThan(merged.findIndex((item) => item.domain === "erc"));
  });

  it("keeps distinct visual observations on one primary object uniquely addressable", () => {
    const project = projectWithInstance();
    const index = buildProjectConnectivityIndex(project, resolver);
    const first = adaptVisualDiagnostic(
      { ...shortSegment, objectIds: ["I1", "foreign-a"] },
      "doc",
      index,
    );
    const second = adaptVisualDiagnostic(
      { ...shortSegment, objectIds: ["I1", "foreign-b"] },
      "doc",
      index,
    );
    expect(first.primary).toEqual(second.primary);
    expect(first.id).not.toBe(second.id);
  });

  it("produces a deterministic merged order", () => {
    const project = projectWithInstance();
    const index = buildProjectConnectivityIndex(project, resolver);
    const erc = runErcChecks(project, index, resolver);
    const visual = [adaptVisualDiagnostic(shortSegment, "doc", index)];
    expect(mergeDiagnostics(visual, erc)).toEqual(
      mergeDiagnostics(erc, visual),
    );
  });

  it("stamps current Document revisions and drops resolved live findings", () => {
    const unresolved = projectWithInstance();
    unresolved.documents[0]!.revision = 3;
    const before = diagnoseProjectSnapshot(unresolved, resolver);
    expect(before).toMatchObject({
      source: "live",
      projectId: "d",
      documentRevisions: [{ documentId: "doc", revision: 3 }],
    });
    expect(before.diagnostics.map((item) => item.code)).toContain(
      "ERC_UNCONNECTED_PIN",
    );

    const resolved = structuredClone(unresolved);
    resolved.documents[0]!.revision = 4;
    resolved.documents[0]!.instances.push({
      id: "I2",
      symbolId: "dual",
      placement: {
        position: { x: 100, y: 0 },
        rotation: 0,
        mirror: "none",
      },
    });
    resolved.documents[0]!.nets = [
      {
        id: "net-left",

        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I2", pinName: "L" },
        ],
      },
      {
        id: "net-right",

        terminals: [
          { instanceId: "I1", pinName: "R" },
          { instanceId: "I2", pinName: "R" },
        ],
      },
    ];
    const after = diagnoseProjectSnapshot(resolved, resolver);
    expect(after.documentRevisions).toEqual([
      { documentId: "doc", revision: 4 },
    ]);
    expect(after.diagnostics.map((item) => item.code)).not.toContain(
      "ERC_UNCONNECTED_PIN",
    );
  });

  it("separates non-gating visual heuristics from actionable findings", () => {
    const project = projectWithInstance();
    const index = buildProjectConnectivityIndex(project, resolver);
    const observationDiagnostic = adaptVisualDiagnostic(
      shortSegment,
      "doc",
      index,
    );
    const [electricalDiagnostic] = runErcChecks(project, index, resolver);
    expect(diagnosticPresentationGroup(observationDiagnostic)).toBe(
      "observation",
    );
    expect(diagnosticPresentationGroup(electricalDiagnostic!)).toBe(
      "actionable",
    );
  });

  it("preserves drafting text locators and object IDs in VISUAL_LABEL_OVERLAP diagnostics (#2895)", () => {
    const project = projectWithInstance();
    const doc = project.documents[0];
    if (!doc) throw new Error("missing doc");
    doc.annotations.push({
      id: "ann-vdd",
      kind: "power-label",
      content: { runs: [{ kind: "text", value: "VDD" }] },
      anchor: { kind: "free", position: { x: 100, y: 100 } },
      alignment: "middle",
      rotation: 0,
      locked: false,
      visible: true,
    });
    (doc.drafting ??= { objects: [] }).objects.push({
      id: "draft-note",
      kind: "text",
      locked: false,
      zIndex: 0,
      anchor: { kind: "free", position: { x: 100, y: 100 } },
      content: { runs: [{ kind: "text", value: "VDD bias" }] },
      typographyToken: "label",
      alignment: "middle",
      rotation: 0,
    });
    const snapshot = diagnoseProjectSnapshot(project, resolver);
    const overlaps = snapshot.diagnostics.filter(
      (item) => item.code === "VISUAL_LABEL_OVERLAP",
    );
    expect(overlaps).toHaveLength(1);
    const [overlap] = overlaps;
    const ids = [
      overlap?.primary.objectId,
      ...(overlap?.related.map((item) => item.objectId) ?? []),
    ];
    expect(ids).toContain("ann-vdd");
    expect(ids).toContain("draft-note");
    const locators = [overlap?.primary, ...(overlap?.related ?? [])];
    expect(locators).toContainEqual(
      expect.objectContaining({ kind: "drafting", objectId: "draft-note" }),
    );
  });

  it("ignores pure drafting-on-drafting overlaps while flagging drafting text against labels (#2895)", () => {
    const project = projectWithInstance();
    const doc = project.documents[0];
    if (!doc) throw new Error("missing doc");
    (doc.drafting ??= { objects: [] }).objects.push(
      {
        id: "draft-a",
        kind: "text",
        locked: false,
        zIndex: 0,
        anchor: { kind: "free", position: { x: 400, y: 400 } },
        content: { runs: [{ kind: "text", value: "Note A" }] },
        typographyToken: "label",
        alignment: "middle",
        rotation: 0,
      },
      {
        id: "draft-b",
        kind: "text",
        locked: false,
        zIndex: 1,
        anchor: { kind: "free", position: { x: 400, y: 400 } },
        content: { runs: [{ kind: "text", value: "Note B" }] },
        typographyToken: "label",
        alignment: "middle",
        rotation: 0,
      },
      {
        id: "draft-note-2",
        kind: "text",
        locked: false,
        zIndex: 2,
        anchor: { kind: "free", position: { x: 200, y: 200 } },
        content: { runs: [{ kind: "text", value: "Vout stage" }] },
        typographyToken: "label",
        alignment: "middle",
        rotation: 0,
      },
    );
    doc.annotations.push({
      id: "ann-out",
      kind: "net-label",
      netId: "net-1",
      content: { runs: [{ kind: "text", value: "Vout" }] },
      anchor: { kind: "free", position: { x: 200, y: 200 } },
      alignment: "middle",
      rotation: 0,
      locked: false,
      visible: true,
    });
    const overlaps = diagnoseProjectSnapshot(
      project,
      resolver,
    ).diagnostics.filter((item) => item.code === "VISUAL_LABEL_OVERLAP");
    expect(overlaps).toHaveLength(1);
    const ids = [
      overlaps[0]?.primary.objectId,
      ...(overlaps[0]?.related.map((item) => item.objectId) ?? []),
    ];
    expect(ids).toContain("draft-note-2");
    expect(ids).toContain("ann-out");
    expect(ids).not.toContain("draft-a");
  });

  it("finds a note a wire runs through, once for the Project and not for one Cell (#3161)", () => {
    const project = projectWithInstance();
    const doc = project.documents[0]!;
    doc.nets.push({ id: "net-w", terminals: [] });
    doc.junctions.push(
      { id: "w-a", netId: "net-w", position: { x: 400, y: 400 } },
      { id: "w-b", netId: "net-w", position: { x: 600, y: 400 } },
    );
    doc.routes.push(
      createRoutePath({
        id: "w",
        netId: "net-w",
        start: { kind: "junction", junctionId: "w-a" },
        end: { kind: "junction", junctionId: "w-b" },
        bends: [],
        modes: ["manual"],
      }),
    );
    (doc.drafting ??= { objects: [] }).objects.push({
      id: "draft-struck",
      kind: "text",
      locked: false,
      zIndex: 0,
      anchor: { kind: "free", position: { x: 500, y: 404 } },
      content: { runs: [{ kind: "text", value: "Tail" }] },
      typographyToken: "label",
      alignment: "middle",
      rotation: 0,
    });
    const struck = (items: readonly Diagnostic[]) =>
      items.filter((item) => item.code === "VISUAL_LABEL_CLEARANCE");
    const [finding, ...rest] = struck(
      diagnoseProjectSnapshot(project, resolver).diagnostics,
    );
    expect(rest).toEqual([]);
    expect(finding?.primary.objectId).toBe("draft-struck");
    expect(finding?.related.map((item) => item.objectId)).toEqual(["w"]);
    expect(diagnosticPresentationGroup(finding!)).toBe("observation");
    // An Agent asks for one Cell and is given label clearance beside it.
    expect(struck(diagnoseCell(project, doc, resolver))).toEqual([]);
  });
});
