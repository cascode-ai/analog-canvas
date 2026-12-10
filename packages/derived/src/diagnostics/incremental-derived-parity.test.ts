import {
  createEmptyProject,
  parseProjectSnapshot,
  readDocumentChangeJournal,
  recordCommittedDocumentChanges,
  type CircuitProject,
  type SchematicDocument,
} from "@icm/model";
import {
  InMemorySymbolResolver,
  builtInSymbols,
  createProjectSymbolResolver,
} from "@icm/symbols";
import { describe, expect, it, vi } from "vitest";

import { buildDocumentDerivedContext } from "../document-derived-context.js";
import { diagnoseLabelClearance } from "../label-clearance.js";
import { diagnoseVisualQuality } from "../visual.js";
import { diagnoseCell } from "./diagnostic.js";

describe("journal-backed incremental derived & ERC parity (#2892)", () => {
  function commitStep(
    before: CircuitProject,
    mutate: (draft: SchematicDocument) => void,
  ): CircuitProject {
    const cloned = structuredClone(before);
    const doc = cloned.documents[0];
    if (!doc) throw new Error("missing document");
    mutate(doc);
    doc.revision += 1;
    const next = parseProjectSnapshot(cloned, before);
    recordCommittedDocumentChanges(before, next);
    const nextDoc = next.documents[0];
    if (!nextDoc) throw new Error("missing committed document");
    expect(readDocumentChangeJournal(nextDoc)?.before).toBe(
      before.documents[0],
    );
    return next;
  }

  function assertColdParity(project: CircuitProject) {
    const doc = project.documents[0];
    if (!doc) throw new Error("missing document");
    const resolver = createProjectSymbolResolver(project, builtInSymbols);

    const incCell = diagnoseCell(project, doc, resolver);
    const incVisual = diagnoseVisualQuality(doc, resolver);
    const incClearance = diagnoseLabelClearance(doc, resolver);

    // Cold clone has no WeakMap cache entry and no document-change-journal link.
    const coldProject = parseProjectSnapshot(structuredClone(project));
    const coldDoc = coldProject.documents[0];
    if (!coldDoc) throw new Error("missing cold document");
    expect(readDocumentChangeJournal(coldDoc)).toBeUndefined();
    const coldResolver = createProjectSymbolResolver(
      coldProject,
      builtInSymbols,
    );

    expect(incVisual).toEqual(diagnoseVisualQuality(coldDoc, coldResolver));
    expect(incClearance).toEqual(diagnoseLabelClearance(coldDoc, coldResolver));
    expect(incCell).toEqual(diagnoseCell(coldProject, coldDoc, coldResolver));
  }

  it("matches cold from-scratch diagnostics across drafting, annotation, instance, and routing commits", () => {
    const base = createEmptyProject("p-inc", "IncrementalParity");
    const first = base.documents[0];
    if (!first) throw new Error("missing first document");
    first.id = "main";
    base.topDocumentId = "main";
    first.instances.push(
      {
        id: "r1",
        reference: "R1",
        symbolId: "resistor",
        placement: {
          position: { x: 100, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        netlist: { parameters: { r: "1k" } },
      },
      {
        id: "r2",
        reference: "R2",
        symbolId: "resistor",
        placement: {
          position: { x: 240, y: 100 },
          rotation: 0,
          mirror: "none",
        },
        netlist: { parameters: { r: "2k" } },
      },
    );
    first.nets.push({
      id: "n1",
      terminals: [
        { instanceId: "r1", pinName: "2" },
        { instanceId: "r2", pinName: "1" },
      ],
    });
    first.routes.push({
      id: "rt1",
      netId: "n1",
      start: { kind: "terminal", instanceId: "r1", pinName: "2" },
      legs: [
        {
          id: "leg1",
          mode: "auto",
          to: {
            kind: "endpoint",
            endpoint: { kind: "terminal", instanceId: "r2", pinName: "1" },
          },
        },
      ],
    });
    first.annotations.push(
      {
        id: "ann-r1",
        kind: "instance-label",
        binding: { kind: "instance-reference", instanceId: "r1" },
        anchor: {
          kind: "object",
          objectId: "r1",
          localOffset: { x: 0, y: -20 },
          fallbackPosition: { x: 100, y: 80 },
        },
        rotation: 0,
        alignment: "middle",
        locked: false,
      },
      {
        id: "ann-r2",
        kind: "instance-label",
        binding: { kind: "instance-reference", instanceId: "r2" },
        anchor: {
          kind: "object",
          objectId: "r2",
          localOffset: { x: 0, y: -20 },
          fallbackPosition: { x: 240, y: 80 },
        },
        rotation: 0,
        alignment: "middle",
        locked: false,
      },
    );

    let project = parseProjectSnapshot(base);
    assertColdParity(project);

    // 1. Add a free drafting note overlapping R1's label (#2895 drafting locator + VISUAL_LABEL_OVERLAP).
    project = commitStep(project, (draft) => {
      draft.drafting = {
        objects: [
          {
            id: "note-overlap",
            kind: "text",
            anchor: { kind: "free", position: { x: 100, y: 80 } },
            content: { runs: [{ kind: "text", value: "Stage A" }] },
            rotation: 0,
            alignment: "middle",
            locked: false,
            zIndex: 0,
          },
        ],
      };
    });
    assertColdParity(project);

    // 2. Move R1's annotation clear of the drafting note.
    project = commitStep(project, (draft) => {
      const ann = draft.annotations[0];
      if (ann && ann.anchor.kind === "object") {
        ann.anchor = {
          ...ann.anchor,
          localOffset: { x: 0, y: 30 },
          fallbackPosition: { x: 100, y: 130 },
        };
      }
    });
    assertColdParity(project);

    // 3. Add a label naming another part ("R2" on R1 -> ERC_LABEL_REFERENCE_MISMATCH).
    project = commitStep(project, (draft) => {
      draft.annotations.push({
        id: "ann-alias-clash",
        kind: "instance-label",
        anchor: {
          kind: "object",
          objectId: "r1",
          localOffset: { x: 0, y: 50 },
          fallbackPosition: { x: 100, y: 150 },
        },
        content: { runs: [{ kind: "text", value: "R2" }] },
        rotation: 0,
        alignment: "middle",
        locked: false,
      });
    });
    assertColdParity(project);

    // 4. Add an unwired instance in empty space.
    project = commitStep(project, (draft) => {
      draft.instances.push({
        id: "r3",
        reference: "R3",
        symbolId: "resistor",
        placement: {
          position: { x: 800, y: 400 },
          rotation: 0,
          mirror: "none",
        },
        netlist: { parameters: { r: "10k" } },
      });
    });
    assertColdParity(project);

    // 5. Legacy styleOverride.background fill triggers occlusion checks without stale cache.
    project = commitStep(project, (draft) => {
      const r1 = draft.instances.find((i) => i.id === "r1");
      if (r1) {
        r1.styleOverride = { background: "#ffffff" };
      }
    });
    assertColdParity(project);

    // 6. Verify journal fast path reuses derived context across createProjectSymbolResolver commits.
    const beforeFastDoc = project.documents[0];
    if (!beforeFastDoc) throw new Error("missing doc");
    project = commitStep(project, (draft) => {
      const r1 = draft.instances.find((i) => i.id === "r1");
      if (r1) delete r1.styleOverride;
    });
    assertColdParity(project);
    const baselineDoc = project.documents[0];
    if (!baselineDoc) throw new Error("missing baseline doc");

    const nextTextProject = commitStep(project, (draft) => {
      draft.drafting = {
        objects: [
          ...(draft.drafting?.objects ?? []),
          {
            id: "note-fast",
            kind: "text",
            anchor: { kind: "free", position: { x: 500, y: 500 } },
            content: { runs: [{ kind: "text", value: "Fast journal hit" }] },
            rotation: 0,
            alignment: "start",
            locked: false,
            zIndex: 1,
          },
        ],
      };
    });
    const nextTextDoc = nextTextProject.documents[0];
    if (!nextTextDoc) throw new Error("missing nextTextDoc");
    const nextResolver = createProjectSymbolResolver(
      nextTextProject,
      builtInSymbols,
    );
    const spy = vi.spyOn(InMemorySymbolResolver.prototype, "resolve");
    try {
      const derived = buildDocumentDerivedContext(nextTextDoc, nextResolver);
      const incVis = diagnoseVisualQuality(nextTextDoc, nextResolver, {
        routingGeometry: derived.routingGeometry,
        contactEvidence: derived.contactEvidence,
        spatialIndex: derived.spatialIndex,
        logicalNetResolution: derived.logicalNetResolution,
        endpointConnections: derived.endpointConnections,
      });
      const incCell = diagnoseCell(nextTextProject, nextTextDoc, nextResolver);
      const fastCalls = spy.mock.calls.length;

      spy.mockClear();
      const coldClone = parseProjectSnapshot(structuredClone(nextTextProject));
      const coldCloneDoc = coldClone.documents[0];
      if (!coldCloneDoc) throw new Error("missing coldCloneDoc");
      const coldResolver = createProjectSymbolResolver(
        coldClone,
        builtInSymbols,
      );
      spy.mockClear();
      const coldDerived = buildDocumentDerivedContext(
        coldCloneDoc,
        coldResolver,
      );
      const coldVis = diagnoseVisualQuality(coldCloneDoc, coldResolver, {
        routingGeometry: coldDerived.routingGeometry,
        contactEvidence: coldDerived.contactEvidence,
        spatialIndex: coldDerived.spatialIndex,
        logicalNetResolution: coldDerived.logicalNetResolution,
        endpointConnections: coldDerived.endpointConnections,
      });
      const coldCell = diagnoseCell(coldClone, coldCloneDoc, coldResolver);
      const coldCalls = spy.mock.calls.length;

      expect(fastCalls).toBeLessThan(coldCalls);
      expect(incVis).toEqual(coldVis);
      expect(incCell).toEqual(coldCell);
    } finally {
      spy.mockRestore();
    }
  });
});
