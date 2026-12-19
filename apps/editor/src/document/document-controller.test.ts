import { createRoutePath } from "@icm/model";
import { describe, expect, it, vi } from "vitest";

import {
  CircuitProjectSchema,
  createEmptyDocument,
  createEmptyProject,
  semanticTextDocument,
  readDocumentChangeJournal,
} from "@icm/model";
import type { SchematicDocument } from "@icm/model";
import {
  buildProjectConnectivityIndex,
  diagnoseProjectSnapshot,
  deriveDocumentContactEvidence,
} from "@icm/derived";
import { hierarchicalSymbolId } from "@icm/symbols";
import {
  createRoutingOperationPlan,
  gateCanvasWireCommit,
  planSetCellSymbolPresentation,
  prepareTransaction,
  proposeBlockSymbolLayout,
} from "@icm/edit-engine";
import {
  CAN_WRITE_MOS_PLACEMENT_DEFAULTS,
  ProjectWriterNotActiveError,
  parseProject,
  serializeProject,
} from "@icm/project-protocol";

import { EditorDocumentController } from "./document-controller";

function instance(id: string) {
  return {
    id,
    symbolId: "resistor",
    placement: null,
  };
}

function hierarchicalProject() {
  const project = createEmptyProject("controller", "Controller");
  const top = project.documents[0]!;
  const child: SchematicDocument = {
    ...structuredClone(top),
    id: "document-child",
    name: "child",
    netlist: { name: "child", terminals: [], formalParameters: [] },
  };
  project.documents.push(child);
  return project;
}

describe("EditorDocumentController", () => {
  it("validates an ordinary Cell edit without reparsing an unrelated drawing", () => {
    const input = hierarchicalProject();
    const peer = input.documents[1]!;
    peer.instances.push(instance("R100"));
    peer.nets.push({
      id: "n1",
      terminals: [{ instanceId: "R100", pinName: "1" }],
    });

    const controller = new EditorDocumentController(input);
    const before = controller.project;
    const original = serializeProject(before);
    const parse = vi.spyOn(CircuitProjectSchema, "safeParse");
    try {
      expect(
        controller.transact([
          { kind: "add_instance", instance: instance("R1") },
        ]),
      ).toMatchObject({ ok: true, applied: true });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
    expect(controller.project.documents[1]).toBe(before.documents[1]);
    expect(CircuitProjectSchema.parse(controller.project)).toEqual(
      controller.project,
    );
    expect(
      parseProject(serializeProject(controller.project)).documents[1],
    ).toEqual(parseProject(original).documents[1]);
  });

  it("installs two scalar Canvas wires without reparsing the Project and restores each complete file", () => {
    const input = hierarchicalProject();
    for (const [i, id] of ["a", "b", "c"].entries()) {
      input.documents[0]!.nets.push({ id, terminals: [] });
      input.documents[0]!.junctions.push({
        id: "J" + id,
        netId: id,
        position: { x: i * 100, y: 0 },
      });
    }
    const controller = new EditorDocumentController(input);
    const reference = new EditorDocumentController(input);
    const peer = controller.project.documents[1];
    const files = [serializeProject(controller.project)];
    for (const sourceNetId of ["b", "c"]) {
      const document = controller.document;
      buildProjectConnectivityIndex(controller.project, controller.resolver);
      const plan = createRoutingOperationPlan(document, {
        intent: "connect",
        diagnostics: [],
        edits: [
          { kind: "merge_nets", targetNetId: "a", sourceNetId },
          {
            kind: "connect_endpoints",
            from: { kind: "junction", junctionId: "Ja" },
            to: { kind: "junction", junctionId: "J" + sourceNetId },
          },
        ],
      });
      const context = {
        canvasProject: controller.project,
        symbolResolver: controller.resolver,
      };
      const gate = gateCanvasWireCommit(document, plan, context);
      if (!gate.ok) throw new Error(gate.message);
      const parse = vi.spyOn(CircuitProjectSchema, "safeParse");
      try {
        const commit = controller.commitPreparedCanvasTransaction(
          gate.edits,
          gate.preparedTransaction,
        );
        expect(commit).toMatchObject({
          ok: true,
          applied: true,
          revision: files.length,
        });
        expect(parse).not.toHaveBeenCalled();
      } finally {
        parse.mockRestore();
      }
      expect(controller.project.documents[1]).toBe(peer);
      expect(CircuitProjectSchema.parse(controller.project)).toEqual(
        controller.project,
      );
      expect(reference.transact(gate.edits)).toMatchObject({
        ok: true,
        applied: true,
      });
      const file = serializeProject(controller.project);
      expect(file).toEqual(serializeProject(reference.project));
      files.push(file);
    }
    const history = [
      ["undo", 1],
      ["undo", 0],
      ["redo", 1],
      ["redo", 2],
    ] as const;
    for (const [index, [kind, saved]] of history.entries()) {
      const result = controller.transact([{ kind }]);
      expect(result).toMatchObject({ ok: true, revision: 3 + index });
      const expected = parseProject(files[saved]!);
      expected.documents[0]!.revision = result.revision;

      expect(serializeProject(expected)).toEqual(
        serializeProject(controller.project),
      );
    }
  });

  it("retains the sibling Cell for Canvas placement and detaches an ordinary receipt with the same transaction ID", () => {
    const input = createEmptyProject("mos", "MOS", "top");
    input.documents.push(createEmptyDocument("peer", "Peer"));
    const controller = new EditorDocumentController(input);
    const peer = controller.project.documents[1];
    const request = {
      actor: { kind: "human" as const, id: "local" },
      transactionId: "place-component",
      projectId: input.id,
      expectedStructureRevision: 0,
      edits: [
        {
          kind: "transact_document" as const,
          documentId: "top",
          expectedRevision: 0,
          edits: [
            {
              kind: "add_instance" as const,
              instance: { id: "M1", symbolId: "nmos", placement: null },
            },
          ],
        },
      ],
    };
    const placed = controller.dispatchProjectTransaction(
      request,
      "top",
      "top",
      "canvas-placement",
    );
    expect(placed.ok).toBe(true);
    expect(placed.project.documents[1]).toBe(peer);
    expect(controller.project.documents[1]).toBe(peer);
    const other = new EditorDocumentController(input);
    const ordinary = other.dispatchProjectTransaction(request);
    expect(ordinary.ok).toBe(true);
    ordinary.project.documents[1]!.name = "Edited response";
    expect(other.project.documents[1]!.name).toBe("Peer");
    expect(other.project).toEqual(controller.project);
  });

  it("records the actual split and merged conductors on the installed snapshot only", () => {
    const input = createEmptyProject("journal", "Journal");
    const doc = input.documents[0]!;
    for (const [id, x, y] of [
      ["a", 0, 0],
      ["b", 50, 100],
    ] as const) {
      doc.nets.push({ id, terminals: [] });
      doc.junctions.push(
        { id: id + "0", netId: id, position: { x, y } },
        { id: id + "1", netId: id, position: { x: x + 100, y } },
      );
      doc.routes.push(
        createRoutePath({
          id: id + "-wire",
          netId: id,
          start: { kind: "junction", junctionId: id + "0" },
          end: { kind: "junction", junctionId: id + "1" },
          bends: [],
          modes: ["manual"],
        }),
      );
    }
    const controller = new EditorDocumentController(input),
      before = controller.document;
    const edits = [
      {
        kind: "add_junction" as const,
        junctionId: "middle",
        netId: "a",
        position: { x: 50, y: 0 },
        split: {
          routeId: "a-wire",
          legId: doc.routes[0]!.legs[0]!.id,
          firstRouteId: "a-left",
          secondRouteId: "a-right",
        },
      },
      { kind: "merge_nets" as const, targetNetId: "a", sourceNetId: "b" },
      {
        kind: "set_route_path" as const,
        route: createRoutePath({
          id: "join",
          netId: "a",
          start: { kind: "junction", junctionId: "middle" },
          end: { kind: "junction", junctionId: "b0" },
          bends: [],
          modes: ["manual"],
        }),
      },
    ];
    const preparation = prepareTransaction(
      before,
      {
        transactionId: "preview",
        documentId: before.id,
        expectedRevision: 0,
        actor: { kind: "human", id: "editor" },
        edits,
        dryRun: true,
      },
      { symbolResolver: controller.resolver },
    );
    expect(preparation.result.ok).toBe(true);
    expect(
      readDocumentChangeJournal(preparation.result.document),
    ).toBeUndefined();
    const result = controller.commitPreparedCanvasTransaction(
      edits,
      preparation.prepared!,
    );
    expect(result.ok).toBe(true);
    const after = controller.document,
      journal = readDocumentChangeJournal(after)!;
    expect(journal.before).toBe(before);
    const expected: string[] = [];
    for (const key of [
      "instances",
      "routes",
      "nets",
      "junctions",
      "annotations",
      "connectivityEvidence",
    ] as const) {
      const old = new Map(
        before[key].map((row) => [row.id, JSON.stringify(row)]),
      );
      const next = new Map(
        after[key].map((row) => [row.id, JSON.stringify(row)]),
      );
      for (const id of new Set([...old.keys(), ...next.keys()]))
        if (old.get(id) !== next.get(id))
          expected.push(
            [
              key,
              id,
              !old.has(id) ? "added" : !next.has(id) ? "removed" : "updated",
            ].join("/"),
          );
    }
    expect(
      journal.rows
        .map((row) => [row.collection, row.id, row.change].join("/"))
        .sort(),
    ).toEqual(expected.sort());
    expect(journal.rows).toEqual(
      expect.arrayContaining([
        { collection: "nets", id: "b", change: "removed" },
        { collection: "routes", id: "a-wire", change: "removed" },
        { collection: "routes", id: "a-right", change: "added" },
        { collection: "junctions", id: "middle", change: "added" },
      ]),
    );
    expect(journal.beforeNetIds).toEqual(["a", "b"]);
    expect(journal.afterNetIds).toEqual(["a"]);
    expect(journal.geometryObjectIds).toEqual(
      expect.arrayContaining(["b0", "b1", "middle", "a-right", "a-wire"]),
    );
    expect(
      controller.commitPreparedCanvasTransaction(edits, preparation.prepared!)
        .ok,
    ).toBe(false);
    expect(controller.document).toBe(after);
    expect(readDocumentChangeJournal(structuredClone(after))).toBeUndefined();
  });
  it("commits a prepared Canvas edit without copying the result Document into either handoff", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const before = controller.document;
    const edits = [{ kind: "add_instance" as const, instance: instance("R1") }];
    const candidate = prepareTransaction(
      before,
      {
        transactionId: "preview",
        documentId: before.id,
        expectedRevision: before.revision,
        actor: { kind: "human", id: "human-local" },
        edits,
        dryRun: true,
      },
      {
        symbolResolver: controller.resolver,
        externalSubcircuitDefinitions:
          controller.project.externalSubcircuitDefinitions,
      },
    );
    expect(candidate.result.ok).toBe(true);
    candidate.result.document.name = "Mutable preview";
    const clone = vi.spyOn(globalThis, "structuredClone");
    try {
      const result = controller.commitPreparedCanvasTransaction(
        edits,
        candidate.prepared!,
      );
      expect(result.ok).toBe(true);
      expect(result.document).toBe(controller.document);
      expect(result.document.name).toBe(before.name);
      expect(result.document.instances.map((i) => i.id)).toContain("R1");
      expect(
        clone.mock.calls.filter(
          ([value]) =>
            typeof value === "object" &&
            value !== null &&
            (("id" in value && value.id === before.id) ||
              ("document" in value &&
                typeof value.document === "object" &&
                value.document !== null &&
                "id" in value.document &&
                value.document.id === before.id)),
        ),
      ).toHaveLength(0);
      expect(
        controller.commitPreparedCanvasTransaction(edits, candidate.prepared!),
      ).toMatchObject({
        ok: false,
        error: { code: "STALE_REVISION" },
      });
    } finally {
      clone.mockRestore();
    }
    expect(controller.transact([{ kind: "undo" }]).document.instances).toEqual(
      before.instances,
    );
  });
  it("preserves the Project, revision and history when a prepared Canvas edit is a no-op", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const before = controller.project;
    const edits = [{ kind: "noop" as const }];
    const candidate = prepareTransaction(
      controller.document,
      {
        transactionId: "preview-noop",
        documentId: controller.document.id,
        expectedRevision: controller.document.revision,
        actor: { kind: "human", id: "human-local" },
        edits,
      },
      {
        symbolResolver: controller.resolver,
        externalSubcircuitDefinitions: before.externalSubcircuitDefinitions,
      },
    );
    expect(
      controller.commitPreparedCanvasTransaction(edits, candidate.prepared!),
    ).toMatchObject({
      ok: true,
      applied: false,
      revision: before.documents[0]!.revision,
      diff: { changedObjectIds: [] },
    });
    expect(controller.project).toBe(before);
    expect(controller.canUndo).toBe(false);
    expect(readDocumentChangeJournal(controller.document)).toBeUndefined();
  });
  it("restores every rotated and mirrored caller of an asymmetric layout in one Undo, with atomic stale/no-op/refused edits", () => {
    const project = hierarchicalProject();
    const root = project.documents[0]!,
      child = project.documents[1]!;
    for (const name of ["A", "B", "C"]) {
      child.instances.push({
        id: `P${name}`,
        symbolId: "port",
        placement: null,
      });
      child.nets.push({
        id: name,
        terminals: [{ instanceId: `P${name}`, pinName: "P" }],
      });
      child.netlist!.terminals.push({
        id: name,
        name,
        netId: name,
        direction: "input",
        interfaceInstanceIds: [`P${name}`],
      });
    }
    child.presentation.cellSymbol = {
      minimumBodySize: { width: 120, height: 100 },
    };
    for (const rotation of [0, 45, 90, 135, 180, 225, 270, 315] as const)
      for (const mirror of ["none", "horizontal", "vertical", "both"] as const)
        root.instances.push({
          id: `X${rotation}-${mirror}`,
          reference: `X${rotation}-${mirror}`,
          symbolId: hierarchicalSymbolId("child"),
          placement: {
            position: { x: rotation * 10, y: mirror.length * 100 },
            rotation,
            mirror,
          },
          netlist: {
            parameters: {},
            binding: { kind: "subcircuit", childDocumentId: child.id },
          },
        });
    const controller = new EditorDocumentController(project);
    const placements = controller.document.instances.map(
      (instance) => instance.placement,
    );
    const proposal = proposeBlockSymbolLayout(
      {
        id: "layout",
        name: "child",
        terminals: child.netlist!.terminals,
        presentation: child.presentation.cellSymbol,
      },
      { kind: "resize", grip: "west", point: { x: -100, y: 0 } },
    );
    expect(proposal.ok).toBe(true);
    if (!proposal.ok) return;
    const request = {
      transactionId: "layout",
      projectId: project.id,
      expectedStructureRevision: controller.project.structureRevision,
      actor: { kind: "human" as const, id: "test" },
      edits: planSetCellSymbolPresentation(
        controller.project,
        child.id,
        proposal.presentation,
      ),
    };
    expect(controller.dispatchProjectTransaction(request)).toMatchObject({
      ok: true,
      applied: true,
    });
    const edited = parseProject(serializeProject(controller.project));
    expect(edited.documents[1]!.presentation.cellSymbol?.bodyBounds).toEqual({
      left: -100,
      right: 60,
      top: -50,
      bottom: 50,
    });
    expect(
      controller.document.instances.map((instance) => instance.placement),
    ).toEqual(placements);
    const same = {
      ...request,
      expectedStructureRevision: controller.project.structureRevision,
      edits: planSetCellSymbolPresentation(
        controller.project,
        child.id,
        proposal.presentation,
      ),
    };
    expect(controller.dispatchProjectTransaction(same)).toMatchObject({
      ok: true,
      applied: false,
    });
    expect(controller.dispatchProjectTransaction(request)).toMatchObject({
      ok: false,
    });
    expect(
      controller.dispatchProjectTransaction({
        ...same,
        edits: planSetCellSymbolPresentation(controller.project, child.id, {
          bodyBounds: { left: 0, right: 10, top: 0, bottom: 10 },
        }),
      }),
    ).toMatchObject({ ok: false });
    expect(controller.transact([{ kind: "undo" }])).toMatchObject({
      ok: true,
      applied: true,
    });
    expect(controller.project.documents[1]!.presentation.cellSymbol).toEqual(
      child.presentation.cellSymbol,
    );
    expect(
      controller.document.instances.map((instance) => instance.placement),
    ).toEqual(placements);
    expect(controller.canUndo).toBe(false);
    expect(controller.transact([{ kind: "redo" }])).toMatchObject({
      ok: true,
      applied: true,
    });
    expect(controller.project.documents[1]!.presentation.cellSymbol).toEqual(
      edited.documents[1]!.presentation.cellSymbol,
    );
  });
  it("reuses current contact evidence without changing transforms, refusals or history", () => {
    const project = createEmptyProject("contact", "Contact");
    const document = project.documents[0]!;
    document.instances = ["A", "B"].map((id) => ({
      id,
      reference: id,
      symbolId: "resistor",
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    }));
    document.nets = ["1", "2"].map((pinName) => ({
      id: `n${pinName}`,
      terminals: ["A", "B"].map((instanceId) => ({ instanceId, pinName })),
    }));
    const plain = new EditorDocumentController(project);
    const hinted = new EditorDocumentController(project);
    let reads = 0;
    const evidence = deriveDocumentContactEvidence(
      hinted.document,
      hinted.resolver,
    );
    const hint = {
      document: hinted.document,
      resolver: hinted.resolver,
      get evidence() {
        reads++;
        return evidence;
      },
    };
    for (const edits of [
      [{ kind: "move_instance", instanceId: "A", position: { x: 40, y: 0 } }],
      [{ kind: "move_instance", instanceId: "A", position: { x: 80, y: 0 } }],
      [{ kind: "undo" }],
      [{ kind: "redo" }],
      [
        {
          kind: "move_instance",
          instanceId: "absent",
          position: { x: 0, y: 0 },
        },
      ],
    ] as const) {
      expect(hinted.transact(edits, hint)).toEqual(plain.transact(edits));
      expect(hinted.project).toEqual(plain.project);
      expect([hinted.canUndo, hinted.canRedo]).toEqual([
        plain.canUndo,
        plain.canRedo,
      ]);
    }
    expect(reads).toBeGreaterThan(0);
    const foreign = {
      document: hinted.document,
      resolver: plain.resolver,
      get evidence(): never {
        throw new Error("foreign resolver evidence");
      },
    };
    expect(
      hinted.transact(
        [
          {
            kind: "move_instance",
            instanceId: "A",
            position: { x: 120, y: 0 },
          },
        ],
        foreign,
      ),
    ).toEqual(
      plain.transact([
        { kind: "move_instance", instanceId: "A", position: { x: 120, y: 0 } },
      ]),
    );
  });
  it("compares shared history without serializing whole Documents", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    controller.transact([{ kind: "add_instance", instance: instance("Rtop") }]);
    const stringify = JSON.stringify;
    let documentsSerialized = 0;
    const spy = vi
      .spyOn(JSON, "stringify")
      .mockImplementation((value, replacer, space) => {
        if (
          value &&
          Array.isArray(value.instances) &&
          Array.isArray(value.routes)
        )
          documentsSerialized++;
        return stringify(value, replacer as never, space);
      });
    try {
      const undone = controller.transact([{ kind: "undo" }]);
      expect(undone).toMatchObject({ ok: true, applied: true, revision: 2 });
      expect(undone.ok && undone.diff.changedObjectIds).toEqual([
        controller.document.id,
        "Rtop",
      ]);
      expect(controller.document.instances).toEqual([]);
      expect(controller.canRedo).toBe(true);
      expect(documentsSerialized).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
  it("shares the frozen Cell with Canvas across rename, undo and redo", () => {
    const project = hierarchicalProject();
    project.documents[0]!.instances.push({
      ...instance("R1"),
      reference: "R1",
    });
    const controller = new EditorDocumentController(project);
    const original = controller.document;
    for (const kind of ["set_instance_reference", "undo", "redo"] as const) {
      const result = controller.transact(
        [
          kind === "set_instance_reference"
            ? { kind, instanceId: "R1", reference: "R2" }
            : { kind },
        ],
        undefined,
        "canvas",
      );
      expect(result.applied).toBe(true);
      expect(result.document).toBe(controller.document);
      expect(Object.isFrozen(result.document.instances[0])).toBe(true);
      expect(result.document.instances[0]!.reference).toBe(
        kind === "undo" ? "R1" : "R2",
      );
      expect(original.instances[0]!.reference).toBe("R1");
    }
  });

  it("keeps returned transaction documents mutable and detached from committed history", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const result = controller.transact([
      { kind: "add_instance", instance: instance("Rtop") },
    ]);
    expect(result.ok).toBe(true);
    result.document.instances.length = 0;
    expect(controller.document.instances.map((item) => item.id)).toContain(
      "Rtop",
    );
    const rejected = controller.dispatchTransaction({
      transactionId: "stale",
      documentId: controller.document.id,
      expectedRevision: 0,
      actor: { kind: "human", id: "editor" },
      edits: [{ kind: "noop" }],
    });
    expect(rejected.ok).toBe(false);
    rejected.document.instances.length = 0;
    expect(controller.document.instances.map((item) => item.id)).toContain(
      "Rtop",
    );
    const undone = controller.transact([{ kind: "undo" }]);
    expect(undone.ok).toBe(true);
    undone.document.name = "Caller edit";
    expect(controller.document.name).not.toBe("Caller edit");
  });

  it("owns a validated clone rather than mutating the caller's Project", () => {
    const source = hierarchicalProject();
    const controller = new EditorDocumentController(source);

    expect(controller.project).not.toBe(source);
    expect(controller.document.id).toBe(source.topDocumentId);
    expect(controller.activeDocumentId).toBe(source.topDocumentId);
  });

  it("commits through the Edit Engine and replaces exactly the active document", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const childBefore = controller.project.documents.find(
      (document) => document.id === "document-child",
    );
    const result = controller.transact([
      { kind: "add_instance", instance: instance("Rtop") },
    ]);

    expect(result.ok && result.applied).toBe(true);
    expect(controller.document.instances).toContainEqual(instance("Rtop"));
    expect(
      controller.project.documents.find(
        (document) => document.id === "document-child",
      ),
    ).toEqual(childBefore);
    expect(controller.transactionsIssued).toBe(1);
    expect(controller.canUndo).toBe(true);
  });

  it("keeps a 16 V channel intact until the GUI supplies a modelled pair", () => {
    const project = createEmptyProject("controller", "Controller");
    project.externalSubcircuitDefinitions.push({
      id: "definition-16v",
      name: "sky130_fd_pr__nfet_g5v0d16v0",
      interfaceStatus: "declared",
      terminals: ["D", "G", "S", "B"].map((name) => ({
        id: `terminal-${name}`,
        name,
        direction: "passive" as const,
      })),
      formalParameters: [],
    });
    project.documents[0]!.instances.push({
      id: "M1",
      reference: "M1",
      symbolId: "ndmos",
      placement: null,
      netlist: {
        binding: {
          kind: "external-subcircuit",
          definitionId: "definition-16v",
        },
        parameters: { w: "5u", l: "2.2u", nf: "1", m: "1" },
      },
    });
    const controller = new EditorDocumentController(project);
    // W 55 µm is modelled only at L 0.7 µm.
    const result = controller.transact([
      {
        kind: "bulk_patch_instance_netlist",
        assignments: [{ instanceId: "M1", set: { w: "55u" } }],
      },
    ]);
    expect(result.ok).toBe(false);
    expect(controller.document.instances[0]!.netlist?.parameters).toEqual({
      w: "5u",
      l: "2.2u",
      nf: "1",
      m: "1",
    });
    const paired = controller.transact([
      {
        kind: "bulk_patch_instance_netlist",
        assignments: [{ instanceId: "M1", set: { w: "55u", l: "700n" } }],
      },
    ]);
    expect(paired.ok && paired.applied).toBe(true);
    expect(controller.document.instances[0]!.netlist?.parameters).toEqual({
      w: "55u",
      l: "700n",
      nf: "1",
      m: "1",
    });
  });

  it("undoes chronologically across Cells without changing the viewed Cell", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    controller.transact([{ kind: "add_instance", instance: instance("Rtop") }]);
    expect(controller.openDocument("document-child")?.name).toBe("child");
    controller.transact([
      { kind: "add_instance", instance: instance("Rchild") },
    ]);

    controller.openDocument(controller.project.topDocumentId);
    expect(controller.canUndo).toBe(true);
    controller.transact([{ kind: "undo" }]);
    expect(controller.document.instances).toContainEqual(instance("Rtop"));

    controller.openDocument("document-child");
    expect(controller.document.instances).toEqual([]);
    expect(controller.canUndo).toBe(true);
    controller.transact([{ kind: "undo" }]);
    expect(controller.activeDocumentId).toBe("document-child");
    expect(controller.project.documents[0]!.instances).toEqual([]);
  });

  it("re-derives resolved diagnostics across undo and redo revisions", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    controller.transact([{ kind: "add_instance", instance: instance("R1") }]);
    const codes = () =>
      diagnoseProjectSnapshot(controller.project, controller.resolver)
        .diagnostics.filter(
          (diagnostic) =>
            diagnostic.primary.documentId === controller.document.id,
        )
        .map((diagnostic) => diagnostic.code);

    expect(codes()).toContain("ERC_UNCONNECTED_PIN");

    controller.transact([
      {
        kind: "connect_endpoints",
        from: { kind: "terminal", instanceId: "R1", pinName: "1" },
        to: { kind: "terminal", instanceId: "R1", pinName: "2" },
        newNetId: "net-r1-loop",
      },
    ]);
    expect(codes()).not.toContain("ERC_UNCONNECTED_PIN");

    controller.transact([{ kind: "undo" }]);
    expect(codes()).toContain("ERC_UNCONNECTED_PIN");

    controller.transact([{ kind: "redo" }]);
    expect(codes()).not.toContain("ERC_UNCONNECTED_PIN");
  });

  it("re-derives endpoint readiness when Wire Delete is undone and redone", () => {
    const project = hierarchicalProject();
    const document = project.documents[0]!;
    document.instances.push(
      {
        id: "M1",
        symbolId: "nmos",
        placement: {
          position: { x: 0, y: 0 },
          rotation: 0,
          mirror: "none",
        },
      },
      {
        id: "M2",
        symbolId: "nmos",
        placement: {
          position: { x: 100, y: 0 },
          rotation: 0,
          mirror: "none",
        },
      },
    );
    document.nets.push({
      id: "net-ports",
      terminals: ["M1", "M2"].map((instanceId) => ({
        instanceId,
        pinName: "D",
      })),
    });
    document.noConnects.push(
      ...["M1", "M2"].flatMap((instanceId) =>
        ["G", "S", "B"].map((pinName) => ({
          id: `nc-${instanceId.toLowerCase()}-${pinName.toLowerCase()}`,
          endpoint: { kind: "terminal" as const, instanceId, pinName },
        })),
      ),
    );
    document.routes.push(
      createRoutePath({
        id: "wire-ports",
        netId: "net-ports",
        start: { kind: "terminal", instanceId: "M1", pinName: "D" },
        end: { kind: "terminal", instanceId: "M2", pinName: "D" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const controller = new EditorDocumentController(project);
    const unconnectedCount = () =>
      diagnoseProjectSnapshot(
        controller.project,
        controller.resolver,
      ).diagnostics.filter(
        (diagnostic) => diagnostic.code === "ERC_UNCONNECTED_PIN",
      ).length;

    expect(unconnectedCount()).toBe(0);
    const cut = controller.transact([
      { kind: "cut_connection", routeId: "wire-ports" },
    ]);
    if (!cut.ok) throw new Error(JSON.stringify(cut, null, 2));
    expect(unconnectedCount()).toBe(2);

    controller.transact([{ kind: "undo" }]);
    expect(unconnectedCount()).toBe(0);

    controller.transact([{ kind: "redo" }]);
    expect(unconnectedCount()).toBe(2);
  });

  it("rejects missing documents without changing the active history", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const activeId = controller.activeDocumentId;

    expect(controller.openDocument("missing")).toBeNull();
    expect(controller.activeDocumentId).toBe(activeId);
  });

  it("resets active document and all histories on Project replacement", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const originalSessionId = controller.projectSessionId;
    controller.transact([{ kind: "add_instance", instance: instance("Rold") }]);
    const replacement = createEmptyProject("replacement", "Replacement");
    replacement.topDocumentId = replacement.documents[0]!.id;

    const document = controller.replaceProject(replacement);

    expect(document.id).toBe(replacement.topDocumentId);
    expect(controller.project.id).toBe("replacement");
    expect(controller.projectSessionId).toMatch(/^replacement:\d+$/u);
    expect(controller.projectSessionId).not.toBe(originalSessionId);
    expect(controller.canUndo).toBe(false);
    expect(controller.canRedo).toBe(false);
  });

  it("uses the Project writer gate for structural commits from an unmarked Cell", () => {
    const input = hierarchicalProject();
    input.documents[0]!.instances.push({
      id: "M1",
      reference: "M1",
      symbolId: "nmos",
      placement: null,
      netlist: { parameters: { w: "1u" }, placementDefaults: ["w"] },
    });
    const controller = new EditorDocumentController(input);
    const before = controller.project;
    const next = structuredClone(before);
    const sibling = next.documents[1]!;
    sibling.name = "Renamed";
    next.structureRevision += 1;

    if (CAN_WRITE_MOS_PLACEMENT_DEFAULTS) {
      expect(controller.commitProjectStructure(next, sibling.id).name).toBe(
        "Renamed",
      );
    } else {
      expect(() => controller.commitProjectStructure(next, sibling.id)).toThrow(
        ProjectWriterNotActiveError,
      );
      expect(controller.project).toBe(before);
      expect(controller.canUndo).toBe(false);
    }
  });

  it("commits a new child Cell without replacing the Project session", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const sessionId = controller.projectSessionId;
    const resolverBefore = controller.resolver;
    controller.transact([{ kind: "add_instance", instance: instance("Rold") }]);
    const project = structuredClone(controller.project);
    const child = createEmptyDocument("document-cell-1", "Cell1");
    project.documents.push(child);
    project.documents[0]!.instances.push({
      id: "X1",
      symbolId: hierarchicalSymbolId("Cell1"),
      placement: {
        position: { x: 0, y: 0 },
        rotation: 0,
        mirror: "none",
      },
      reference: "X1",
      netlist: {
        parameters: {},
        binding: {
          kind: "subcircuit",
          childDocumentId: child.id,
        },
      },
    });
    project.structureRevision += 1;

    const active = controller.commitProjectStructure(project);

    expect(active.id).toBe(controller.project.topDocumentId);
    expect(controller.projectSessionId).toBe(sessionId);
    expect(controller.resolver).not.toBe(resolverBefore);
    expect(
      controller.resolver.resolve(hierarchicalSymbolId("Cell1")),
    ).toBeDefined();
    expect(controller.canUndo).toBe(true);
    expect(controller.openDocument(child.id)?.id).toBe(child.id);
    const undo = controller.transact([{ kind: "undo" }]);
    expect(undo.ok && undo.applied).toBe(true);
    expect(controller.project.documents).toHaveLength(2);
    expect(
      controller.project.documents.some(
        (document) => document.id === "document-cell-1",
      ),
    ).toBe(false);
    expect(controller.document.id).toBe(controller.project.topDocumentId);
    expect(controller.canRedo).toBe(true);

    const redo = controller.transact([{ kind: "redo" }]);
    expect(redo.ok && redo.applied).toBe(true);
    expect(
      controller.project.documents.some(
        (document) => document.id === "document-cell-1",
      ),
    ).toBe(true);
  });

  it("dispatches an Agent transaction as one undo item without rebuilding symbols", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const resolverBefore = controller.resolver;
    const revisionBefore = controller.document.revision;

    const result = controller.dispatchTransaction({
      transactionId: "agent-1",
      documentId: controller.activeDocumentId,
      expectedRevision: revisionBefore,
      actor: { kind: "agent", id: "codex" },
      edits: [{ kind: "add_instance", instance: instance("Ragent") }],
    });

    expect(result.ok && result.applied).toBe(true);
    expect(controller.document.instances).toContainEqual(instance("Ragent"));
    expect(controller.document.revision).toBe(revisionBefore + 1);
    expect(controller.canUndo).toBe(true);
    expect(controller.resolver).toBe(resolverBefore);

    // One Agent transaction is one undo item: a single undo restores the
    // pre-Agent state through the shared history.
    controller.transact([{ kind: "undo" }]);
    expect(controller.document.instances).not.toContainEqual(
      instance("Ragent"),
    );
    expect(controller.resolver).toBe(resolverBefore);
  });

  it("rebuilds symbols for a definition-level Document edit", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    controller.openDocument("document-child");
    const resolverBefore = controller.resolver;

    const result = controller.dispatchTransaction({
      transactionId: "cell-symbol-presentation",
      documentId: "document-child",
      expectedRevision: controller.document.revision,
      actor: { kind: "human", id: "human-local" },
      edits: [
        {
          kind: "set_cell_symbol_presentation",
          presentation: { minimumBodySize: { width: 120, height: 80 } },
        },
      ],
    });

    expect(result.ok && result.applied).toBe(true);
    expect(controller.resolver).not.toBe(resolverBefore);
  });

  it("refreshes inherited Port formatting but not annotation positioning, including Undo", () => {
    const project = hierarchicalProject();
    const child = project.documents[1]!;
    child.instances.push({ id: "P1", symbolId: "port", placement: null });
    child.nets.push({
      id: "net",
      terminals: [{ instanceId: "P1", pinName: "P" }],
    });
    child.netlist!.terminals.push({
      id: "out",
      name: "Vout",
      netId: "net",
      direction: "output",
      interfaceInstanceIds: ["P1"],
    });
    const controller = new EditorDocumentController(project);
    controller.openDocument(child.id);
    const before = controller.resolver;
    const annotation: SchematicDocument["annotations"][number] = {
      id: "label",
      kind: "instance-label",
      binding: { kind: "cell-terminal-name", terminalId: "out" },
      formatOverride: {
        runs: [
          { kind: "text", value: "V" },
          {
            kind: "span",
            style: "subscript",
            children: [{ kind: "text", value: "out" }],
          },
        ],
      },
      anchor: {
        kind: "object",
        objectId: "P1",
        localOffset: { x: 0, y: 0 },
        fallbackPosition: { x: 0, y: 0 },
      },
      alignment: "start",
      rotation: 0,
      locked: false,
    };
    expect(
      controller.transact([{ kind: "upsert_schematic_annotation", annotation }])
        .ok,
    ).toBe(true);
    const formatted = controller.resolver;
    expect(formatted).not.toBe(before);
    expect(
      formatted.resolve(hierarchicalSymbolId("child"))!.definition.pins[0]!
        .presentation.nameContent,
    ).toEqual(annotation.formatOverride);
    const moved = structuredClone(annotation);
    if (moved.anchor.kind === "object") moved.anchor.localOffset.x = 20;
    expect(
      controller.transact([
        { kind: "upsert_schematic_annotation", annotation: moved },
      ]).ok,
    ).toBe(true);
    expect(controller.resolver).toBe(formatted);
    controller.transact([{ kind: "undo" }]);
    expect(controller.resolver).toBe(formatted);
    controller.transact([{ kind: "undo" }]);
    expect(controller.resolver).not.toBe(formatted);
    expect(
      controller.resolver.resolve(hierarchicalSymbolId("child"))!.definition
        .pins[0]!.presentation.nameContent,
    ).toEqual(semanticTextDocument("Vout", "formal-port"));
  });

  it("leaves history, Project, and resolver unchanged on a dry-run dispatch", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const revisionBefore = controller.document.revision;
    const resolverBefore = controller.resolver;

    const result = controller.dispatchTransaction({
      transactionId: "agent-dry",
      documentId: controller.activeDocumentId,
      expectedRevision: revisionBefore,
      actor: { kind: "agent", id: "codex" },
      dryRun: true,
      edits: [{ kind: "add_instance", instance: instance("Rdry") }],
    });

    expect(result.ok).toBe(true);
    expect(result.applied).toBe(false);
    expect(controller.document.revision).toBe(revisionBefore);
    expect(controller.document.instances).not.toContainEqual(instance("Rdry"));
    expect(controller.canUndo).toBe(false);
    expect(controller.resolver).toBe(resolverBefore);
  });

  it.each(["add_instance", "undo", "redo"] as const)(
    "rejects a stale %s revision and preserves history",
    (kind) => {
      const controller = new EditorDocumentController(hierarchicalProject());
      controller.transact([{ kind: "add_instance", instance: instance("R1") }]);
      const current = controller.document.revision;

      const result = controller.dispatchTransaction({
        transactionId: "agent-stale",
        documentId: controller.activeDocumentId,
        expectedRevision: current - 1,
        actor: { kind: "agent", id: "codex" },
        edits:
          kind === "add_instance"
            ? [{ kind, instance: instance("Rstale") }]
            : [{ kind }],
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("STALE_REVISION");
        expect(result.revision).toBe(current);
      }
      expect(controller.canUndo).toBe(true);
      expect(controller.canRedo).toBe(false);
    },
  );

  it("dispatches to a non-active Document without retargeting the active one", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const activeId = controller.activeDocumentId;

    const result = controller.dispatchTransaction({
      transactionId: "agent-child",
      documentId: "document-child",
      expectedRevision: controller.project.documents.find(
        (d) => d.id === "document-child",
      )!.revision,
      actor: { kind: "agent", id: "codex" },
      edits: [{ kind: "add_instance", instance: instance("Rchild") }],
    });

    expect(result.ok && result.applied).toBe(true);
    expect(controller.activeDocumentId).toBe(activeId);
    // The active Document is untouched; only the child Document changed.
    expect(controller.document.instances).toEqual([]);
    expect(
      controller.project.documents.find((d) => d.id === "document-child")!
        .instances,
    ).toContainEqual(instance("Rchild"));
  });

  it("returns a typed rejection when the dispatched Document is absent", () => {
    const controller = new EditorDocumentController(hierarchicalProject());
    const revisionBefore = controller.document.revision;

    const result = controller.dispatchTransaction({
      transactionId: "agent-missing",
      documentId: "does-not-exist",
      expectedRevision: revisionBefore,
      actor: { kind: "agent", id: "codex" },
      edits: [{ kind: "add_instance", instance: instance("Rmissing") }],
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("OBJECT_NOT_FOUND");
    }
    expect(controller.document.revision).toBe(revisionBefore);
  });
});

it("removes unused classes, restores custom geometry on undo, and inserts fresh library geometry", () => {
  const project = createEmptyProject("class-history", "Class history");
  project.documents[0]!.instances.push(instance("R1"));
  const initial = new EditorDocumentController(project);
  const saved = structuredClone(initial.project);
  const definition = saved.componentDefinitions![0]!;
  definition.symbol.primitives = [
    { kind: "circle", center: { x: 0, y: 0 }, radius: 9 },
  ];
  const controller = new EditorDocumentController(saved);
  expect(
    controller.transact([{ kind: "remove_instance", instanceId: "R1" }]).ok,
  ).toBe(true);
  expect(controller.project.componentDefinitions).toBeUndefined();
  expect(controller.transact([{ kind: "undo" }]).ok).toBe(true);
  expect(
    controller.resolver.resolve("resistor")!.definition.primitives,
  ).toEqual(definition.symbol.primitives);
  expect(controller.transact([{ kind: "redo" }]).ok).toBe(true);
  expect(controller.project.componentDefinitions).toBeUndefined();
  expect(
    controller.transact([{ kind: "add_instance", instance: instance("R2") }])
      .ok,
  ).toBe(true);
  expect(
    controller.resolver.resolve("resistor")!.definition.primitives,
  ).not.toEqual(definition.symbol.primitives);
  expect(controller.transact([{ kind: "undo" }]).ok).toBe(true);
  expect(controller.transact([{ kind: "undo" }]).ok).toBe(true);
  expect(
    controller.resolver.resolve("resistor")!.definition.primitives,
  ).toEqual(definition.symbol.primitives);
});
