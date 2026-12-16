import { createEmptyProject, type SchematicDocument } from "@icm/model";
import { executeTransaction, type SchematicEdit } from "@icm/edit-engine";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";
import { describe, expect, it, vi } from "vitest";

import {
  documentSettingsCodeValue,
  type CanvasPreferenceCodeValue,
} from "../features/editor-shell/document-settings-code";
import { createNetlistExportProfile } from "../features/netlist-export/netlist-process-presets";
import { applyLabelSubscriptCase } from "../features/text-editing/label-subscript-case";
import {
  applyAnnotationTextFromDock,
  applyComponentPropertiesFromDock,
  applyDocumentSettingsFromDock,
  applyGroupPropertiesFromDock,
  renameInstanceReferenceFromDock,
  renameNetLabelFromDock,
} from "./properties-dock-apply";

type DocumentAnnotation = SchematicDocument["annotations"][number];

const resolver = new InMemorySymbolResolver(builtInSymbols);

const DEFAULT_CANVAS: CanvasPreferenceCodeValue = {
  showGrid: true,
  annotationGrid: 5,
  drawAngle: "orthogonal",
  scrollBehavior: "zoom",
};

function commitOnDocument(
  document: SchematicDocument,
  transactionId: string,
  edits: SchematicEdit[],
) {
  return executeTransaction(
    document,
    {
      transactionId,
      documentId: document.id,
      expectedRevision: document.revision,
      actor: { kind: "human", id: "test" },
      edits,
    },
    { symbolResolver: resolver },
  );
}

function resistorEdit(
  id: string,
  x: number,
  parameters: Record<string, string>,
): SchematicEdit {
  return {
    kind: "add_instance",
    instance: {
      id,
      symbolId: "resistor",
      reference: id,
      placement: { position: { x, y: 0 }, rotation: 0, mirror: "none" },
      netlist: {
        binding: { kind: "primitive", deviceClass: "resistor" },
        parameters,
      },
    },
  };
}

describe("properties-dock-apply", () => {
  it("applies presentation style and canvas preference changes through document settings", () => {
    const project = createEmptyProject("proj-1", "Test");
    const document = project.documents[0]!;
    const current = documentSettingsCodeValue(document, DEFAULT_CANVAS);
    const next = {
      ...current,
      crossings: "hop" as const,
      canvas: {
        ...current.canvas,
        showGrid: false,
        annotationGrid: 10 as const,
      },
    };

    const committedEdits: SchematicEdit[] = [];
    const setGridDotsVisible = vi.fn();
    const setAnnotationGrid = vi.fn();
    const setDrawAngleMode = vi.fn();
    const setWheelBehavior = vi.fn();
    const setStatus = vi.fn();

    const result = applyDocumentSettingsFromDock(
      {
        project,
        document,
        resolver,
        canvas: DEFAULT_CANVAS,
        setGridDotsVisible,
        setAnnotationGrid,
        setDrawAngleMode,
        setWheelBehavior,
        commitProjectStructure: vi.fn(),
        transact: (edits) => {
          committedEdits.push(...edits);
          const tx = commitOnDocument(document, "tx-doc-settings", edits);
          return { ok: tx.ok };
        },
        setStatus,
      },
      next,
      current,
      applyLabelSubscriptCase,
    );

    expect(result).toEqual({ ok: true });
    expect(committedEdits).toEqual([
      expect.objectContaining({
        kind: "set_presentation_style",
        crossingStyle: "hop",
      }),
    ]);
    expect(setGridDotsVisible).toHaveBeenCalledWith(false);
    expect(setAnnotationGrid).toHaveBeenCalledWith(10);
    expect(setDrawAngleMode).not.toHaveBeenCalled();
    expect(setWheelBehavior).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenCalledWith("Updated Properties code");
  });

  it("returns rejection without mutating canvas preferences when document settings transaction fails", () => {
    const project = createEmptyProject("proj-2", "Test");
    const document = project.documents[0]!;
    const current = documentSettingsCodeValue(document, DEFAULT_CANVAS);
    const next = {
      ...current,
      crossings: "hop" as const,
      canvas: { ...current.canvas, showGrid: false },
    };
    const setGridDotsVisible = vi.fn();

    const result = applyDocumentSettingsFromDock(
      {
        project,
        document,
        resolver,
        canvas: DEFAULT_CANVAS,
        setGridDotsVisible,
        setAnnotationGrid: vi.fn(),
        setDrawAngleMode: vi.fn(),
        setWheelBehavior: vi.fn(),
        commitProjectStructure: vi.fn(),
        transact: () => ({ ok: false }),
        setStatus: vi.fn(),
      },
      next,
      current,
      applyLabelSubscriptCase,
    );

    expect(result).toEqual({
      ok: false,
      message: "Properties code was rejected",
    });
    expect(setGridDotsVisible).not.toHaveBeenCalled();
  });

  it("handles unchanged and committed component property updates through the edit engine", () => {
    const project = createEmptyProject("proj-3", "Test");
    const placed = commitOnDocument(project.documents[0]!, "tx-place-r1", [
      resistorEdit("R1", 0, { value: "10k" }),
    ]);
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    const nextProject = { ...project, documents: [placed.document] };
    const instance = placed.document.instances[0]!;
    const setStatus = vi.fn();
    let currentDoc = placed.document;
    const transact = vi.fn((edits: SchematicEdit[]) => {
      const tx = commitOnDocument(currentDoc, "tx-component-apply", edits);
      if (tx.ok) currentDoc = tx.document;
      return { ok: tx.ok };
    });

    const unchanged = applyComponentPropertiesFromDock(
      {
        project: nextProject,
        document: placed.document,
        resolver,
        instance,
        currentTarget: "resistor",
        modelProfile: createNetlistExportProfile("abstract"),
        commitStructure: vi.fn(() => true),
        transactConnectivity: vi.fn(() => ({ ok: true })),
        transact,
        setStatus,
      },
      {
        placement: null,
        appearance: { color: "auto" },
        display: { visualAnnotation: false, value: false, parameters: {} },
        parameters: { value: "10k" },
      },
      [],
    );
    expect(unchanged).toEqual({ ok: true });
    expect(transact).not.toHaveBeenCalled();
    expect(setStatus).toHaveBeenCalledWith(
      "Canvas properties for R1 are already up to date",
    );

    const updated = applyComponentPropertiesFromDock(
      {
        project: nextProject,
        document: placed.document,
        resolver,
        instance,
        currentTarget: "resistor",
        modelProfile: createNetlistExportProfile("abstract"),
        commitStructure: vi.fn(() => true),
        transactConnectivity: vi.fn(() => ({ ok: true })),
        transact,
        setStatus,
      },
      {
        netlistName: "RLOAD",
        placement: null,
        appearance: { color: "auto" },
        display: { visualAnnotation: false, value: false, parameters: {} },
        parameters: { value: "22k" },
      },
      ["value"],
    );
    expect(updated).toEqual({ ok: true });
    expect(currentDoc.instances[0]?.reference).toBe("RLOAD");
    expect(currentDoc.instances[0]?.netlist?.parameters.value).toBe("22k");
    expect(setStatus).toHaveBeenLastCalledWith(
      "Applied Canvas property code to RLOAD",
    );
  });

  it("rejects invalid group value display and commits shared group appearance edits", () => {
    const project = createEmptyProject("proj-group", "Test");
    const placed = commitOnDocument(project.documents[0]!, "tx-place-group", [
      resistorEdit("R1", 0, {}),
      resistorEdit("R2", 40, { value: "1k" }),
    ]);
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    const nextProject = { ...project, documents: [placed.document] };
    let currentDoc = placed.document;
    const transact = vi.fn((edits: SchematicEdit[]) => {
      const tx = commitOnDocument(currentDoc, "tx-group-apply", edits);
      if (tx.ok) currentDoc = tx.document;
      return { ok: tx.ok };
    });
    const setStatus = vi.fn();

    const rejected = applyGroupPropertiesFromDock(
      {
        project: nextProject,
        document: placed.document,
        resolver,
        selectedIds: ["R1", "R2"],
        selectedGroupInstances: placed.document.instances,
        selectedGroupReferenceVisibility: false,
        selectedGroupValueInstances: placed.document.instances,
        selectedGroupValueVisibility: false,
        selectedGroupContext: {
          symbol: "resistor",
          reference: false,
          value: false,
          foreground: "auto",
          parameters: null,
        },
        referenceLabelVisibilityEdits: () => [],
        valueVisibilityEdits: () => [],
        commitStructure: vi.fn(() => true),
        transact,
        setStatus,
      },
      {
        symbol: "resistor",
        appearance: { color: "auto" },
        display: { visualAnnotation: false, value: true },
        parameters: "",
      },
    );
    expect(rejected).toEqual({
      ok: false,
      message: "Set valid component values before enabling their display",
    });
    expect(transact).not.toHaveBeenCalled();

    const applied = applyGroupPropertiesFromDock(
      {
        project: nextProject,
        document: placed.document,
        resolver,
        selectedIds: ["R1", "R2"],
        selectedGroupInstances: placed.document.instances,
        selectedGroupReferenceVisibility: false,
        selectedGroupValueInstances: placed.document.instances,
        selectedGroupValueVisibility: false,
        selectedGroupContext: {
          symbol: "resistor",
          reference: false,
          value: false,
          foreground: "auto",
          parameters: null,
        },
        referenceLabelVisibilityEdits: () => [],
        valueVisibilityEdits: () => [],
        commitStructure: vi.fn(() => true),
        transact,
        setStatus,
      },
      {
        symbol: "resistor",
        appearance: { color: "#1d4ed8" },
        display: { visualAnnotation: false, value: false },
        parameters: "",
      },
    );
    expect(applied).toEqual({ ok: true });
    expect(
      currentDoc.instances.every(
        (item) => item.styleOverride?.foreground === "#1d4ed8",
      ),
    ).toBe(true);
    expect(setStatus).toHaveBeenCalledWith(
      "Updated shared properties on 2 components",
    );
  });

  it("applies annotation edits, instance-reference renames, and net-label renames via the edit engine", () => {
    const project = createEmptyProject("proj-4", "Test");
    const refAnnotation: DocumentAnnotation = {
      id: "ann-1",
      kind: "instance-label",
      binding: { kind: "instance-reference", instanceId: "R1" },
      anchor: {
        kind: "object",
        objectId: "R1",
        localOffset: { x: 0, y: 0 },
        fallbackPosition: { x: 0, y: 0 },
      },
      rotation: 0,
      alignment: "start",
      locked: false,
      visible: true,
      sizeScale: 1,
    };
    const seeded = commitOnDocument(project.documents[0]!, "tx-seed-ann", [
      resistorEdit("R1", 0, { value: "1k" }),
      { kind: "upsert_schematic_annotation", annotation: refAnnotation },
    ]);
    expect(seeded).toMatchObject({ ok: true });
    if (!seeded.ok) return;

    const resistorPin = builtInSymbols.find(
      (symbol) => symbol.id === "resistor",
    )?.pins[0]?.name;
    expect(resistorPin).toBeTruthy();
    let currentDoc: SchematicDocument = {
      ...seeded.document,
      nets: [
        ...seeded.document.nets,
        {
          id: "net-1",
          terminals: [{ instanceId: "R1", pinName: resistorPin! }],
        },
      ],
    };
    const setStatus = vi.fn();
    const transact = (edits: SchematicEdit[]) => {
      const tx = commitOnDocument(currentDoc, "tx-ann-op", edits);
      if (tx.ok) currentDoc = tx.document;
      return { ok: tx.ok };
    };

    const updatedRef: DocumentAnnotation = { ...refAnnotation, sizeScale: 1.2 };
    expect(
      applyAnnotationTextFromDock(
        {
          document: currentDoc,
          selectedAnnotation: refAnnotation,
          selectedAnnotationIds: [refAnnotation.id],
          transact,
          setStatus,
        },
        updatedRef,
      ),
    ).toEqual({ ok: true });
    expect(currentDoc.annotations[0]?.sizeScale).toBe(1.2);
    expect(setStatus).toHaveBeenCalledWith("Updated annotation properties");

    const renamedAnn: DocumentAnnotation = { ...updatedRef, sizeScale: 1.4 };
    expect(
      renameInstanceReferenceFromDock(
        { document: currentDoc, selectedAnnotation: updatedRef, transact },
        "R2",
        renamedAnn,
      ),
    ).toEqual({ ok: true });
    expect(currentDoc.instances[0]?.reference).toBe("R2");
    expect(currentDoc.annotations[0]?.sizeScale).toBe(1.4);

    const netAnnotation: DocumentAnnotation = {
      id: "ann-net",
      kind: "net-label",
      netId: "net-1",
      binding: { kind: "net-name", netId: "net-1" },
      anchor: { kind: "free", position: { x: 0, y: 0 } },
      rotation: 0,
      alignment: "start",
      locked: false,
      visible: true,
      sizeScale: 1,
    };
    expect(
      renameNetLabelFromDock(
        {
          document: currentDoc,
          selectedAnnotation: netAnnotation,
          netLabelEditsForRoute: () => null,
          netNameEditsForAnnotation: () => null,
          transact,
          setStatus,
        },
        "BAD!",
      ),
    ).toEqual({
      ok: false,
      message: "Could not rename this label to BAD!",
    });
    expect(
      renameNetLabelFromDock(
        {
          document: currentDoc,
          selectedAnnotation: netAnnotation,
          netLabelEditsForRoute: () => null,
          netNameEditsForAnnotation: () => [
            { kind: "upsert_schematic_annotation", annotation: netAnnotation },
            {
              kind: "upsert_connectivity_evidence",
              evidence: {
                id: "ev-vin",
                kind: "name-claim",
                netId: "net-1",
                scope: "local",
                name: "VIN",
                owner: { kind: "net-label", annotationId: netAnnotation.id },
              },
            },
          ],
          transact,
          setStatus,
        },
        "VIN",
      ),
    ).toEqual({ ok: true });
    expect(
      currentDoc.connectivityEvidence.some(
        (item) => item.kind === "name-claim" && item.name === "VIN",
      ),
    ).toBe(true);
    expect(setStatus).toHaveBeenLastCalledWith("Renamed the Net to VIN");
  });
});
