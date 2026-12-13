import { describe, expect, it } from "vitest";
import {
  createEmptyProject,
  createRoutePath,
  type SchematicDocument,
} from "@icm/model";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import {
  buildDocumentSpatialIndex,
  createLabelClearanceContext,
  deriveDocumentContactEvidence,
  deriveNetConnectivityContext,
  diagnoseVisualQuality,
  resolveDocumentRoutingGeometry,
} from "@icm/derived";
import { createLargePerformanceFixture } from "../../derived/src/test-support/large-performance-fixture.js";
import { createRouteClearance } from "./route-clearance.js";
import { createRouteClearanceScene } from "./route-clearance-scene.js";
import { createBatchClearanceState } from "./wire-batch-clearance-state.js";
import { createContactPlanningDraft } from "./contact-planning-draft.js";
import { executeTransaction, type SchematicEdit } from "./transaction.js";
import { planWireBatch, type WirePlanNote } from "./wire-batch-planner.js";
import type { WireIntent } from "./wire-intent-planner.js";

const resolver = new InMemorySymbolResolver(builtInSymbols);

function createMultiStageBatchDoc(stages = 25): SchematicDocument {
  const project = createEmptyProject("multi-stage", "Multi-stage schematic");
  const doc = project.documents[0]!;
  for (let stage = 0; stage < stages; stage += 1) {
    const col = stage % 5;
    const row = Math.floor(stage / 5);
    const ox = 100 + col * 320;
    const oy = 100 + row * 240;
    doc.instances.push(
      {
        id: `M${stage}_1`,
        reference: `M${stage * 2 + 1}`,
        symbolId: "nmos",
        placement: { position: { x: ox, y: oy }, rotation: 0, mirror: "none" },
      },
      {
        id: `M${stage}_2`,
        reference: `M${stage * 2 + 2}`,
        symbolId: "nmos",
        placement: {
          position: { x: ox + 120, y: oy },
          rotation: 0,
          mirror: "horizontal",
        },
      },
      {
        id: `R${stage}_1`,
        reference: `R${stage * 2 + 1}`,
        symbolId: "resistor",
        placement: {
          position: { x: ox, y: oy - 100 },
          rotation: 90,
          mirror: "none",
        },
      },
      {
        id: `R${stage}_2`,
        reference: `R${stage * 2 + 2}`,
        symbolId: "resistor",
        placement: {
          position: { x: ox + 120, y: oy - 100 },
          rotation: 90,
          mirror: "none",
        },
      },
    );
  }
  return doc;
}

function createDenseRoutingField(): SchematicDocument {
  const project = createEmptyProject("dense-field", "Dense routing field");
  const doc = project.documents[0]!;
  for (let row = 0; row < 8; row += 1) {
    for (let col = 0; col < 12; col += 1) {
      const id = `R_${row}_${col}`;
      doc.instances.push({
        id,
        reference: `R${row * 12 + col + 1}`,
        symbolId: "resistor",
        placement: {
          position: { x: 100 + col * 80, y: 100 + row * 80 },
          rotation: 0,
          mirror: "none",
        },
      });
    }
  }
  for (let row = 0; row < 7; row += 1) {
    const netId = `bus-${row}`;
    const y = 140 + row * 80;
    const leftId = `J_L_${row}`;
    const rightId = `J_R_${row}`;
    doc.nets.push({ id: netId, terminals: [] });
    doc.junctions.push(
      { id: leftId, netId, position: { x: 60, y }, role: "route-anchor" },
      { id: rightId, netId, position: { x: 1080, y }, role: "route-anchor" },
    );
    doc.routes.push(
      createRoutePath({
        id: `route-bus-${row}`,
        netId,
        start: { kind: "junction", junctionId: leftId },
        end: { kind: "junction", junctionId: rightId },
        bends: [],
        modes: ["manual"],
      }),
    );
  }
  return doc;
}

function createHighFanoutContactDoc(fanout = 100): SchematicDocument {
  const project = createEmptyProject("high-fanout", "High fanout");
  const doc = project.documents[0]!;
  doc.nets.push({ id: "vdd", terminals: [] });
  for (let i = 0; i < fanout; i += 1) {
    const x = 100 + i * 40;
    doc.instances.push({
      id: `R${i}`,
      reference: `R${i + 1}`,
      symbolId: "resistor",
      placement: { position: { x, y: 160 }, rotation: 90, mirror: "none" },
    });
    doc.nets[0]!.terminals.push({ instanceId: `R${i}`, pinName: "1" });
    doc.junctions.push({
      id: `J${i}`,
      netId: "vdd",
      position: { x, y: 100 },
      role: "branch",
    });
    doc.routes.push(
      createRoutePath({
        id: `drop-${i}`,
        netId: "vdd",
        start: { kind: "junction", junctionId: `J${i}` },
        end: { kind: "terminal", instanceId: `R${i}`, pinName: "1" },
        bends: [],
        modes: ["manual"],
      }),
    );
    if (i > 0) {
      doc.routes.push(
        createRoutePath({
          id: `trunk-${i}`,
          netId: "vdd",
          start: { kind: "junction", junctionId: `J${i - 1}` },
          end: { kind: "junction", junctionId: `J${i}` },
          bends: [],
          modes: ["manual"],
        }),
      );
    }
  }
  return doc;
}

function replaySingleIntents(
  document: SchematicDocument,
  intents: readonly WireIntent[],
): { edits: SchematicEdit[]; notes: WirePlanNote[] } {
  const draft = createContactPlanningDraft(document, resolver);
  const notes: WirePlanNote[] = [];
  for (let index = 0; index < intents.length; index += 1) {
    const planned = planWireBatch(draft.document, resolver, intents[index]!, {
      keepClear: true,
    });
    if (typeof planned === "string") {
      throw new Error(`Reference replay refused wire ${index + 1}: ${planned}`);
    }
    const materialized = planned.edits.map((edit): SchematicEdit =>
      edit.kind === "add_junction" &&
      !document.nets.some((net) => net.id === edit.netId)
        ? { ...edit, createNet: true }
        : edit,
    );
    for (const edit of materialized) draft.apply(edit);
    for (const note of planned.notes ?? []) {
      notes.push({
        ...note,
        wireIndex: index,
        message: note.message.replace(/^Wire 1:/, `Wire ${index + 1}:`),
      });
    }
  }
  return { edits: draft.edits, notes };
}

describe("routing and derived geometry scaling parity (#2698)", () => {
  it("matches fresh and reusable RouteClearanceScene outputs across dense A* paths, conflicts, and crossings", () => {
    const denseDoc = createDenseRoutingField();
    const ctx = deriveNetConnectivityContext(denseDoc, resolver);
    const own = {
      logicalIds: new Set<string>(),
      endpointKeys: new Set<string>(),
      avoid: true,
    };
    const fresh = createRouteClearance(denseDoc, resolver, ctx, own);
    const scene = createRouteClearanceScene(denseDoc, resolver, ctx);
    const reused = createRouteClearance(denseDoc, resolver, ctx, own, {
      scene,
      logicalNetResolution: ctx.logicalNetResolution,
    });

    let routed = 0;
    for (let i = 0; i < 16; i += 1) {
      const from = {
        kind: "terminal" as const,
        instanceId: `R_${i % 4}_${(i * 3) % 10}`,
        pinName: "2",
      };
      const to = {
        kind: "terminal" as const,
        instanceId: `R_${4 + (i % 4)}_${(i * 3 + 2) % 10}`,
        pinName: "1",
      };
      const left = fresh.path(from, to);
      const right = reused.path(from, to);
      expect(right).toStrictEqual(left);
      if (typeof left !== "string" && left.points) {
        routed += 1;
        expect(reused.crossings(left.points)).toStrictEqual(
          fresh.crossings(left.points),
        );
        expect(reused.conflict(left.points, [from, to])).toBe(
          fresh.conflict(left.points, [from, to]),
        );
      }
    }
    expect(routed).toBeGreaterThan(0);
  });

  it("plans a dense multi-stage wire batch incrementally and commits cleanly in one transaction", () => {
    const stageDoc = createMultiStageBatchDoc(25);
    const intents: WireIntent[] = [];
    for (let stage = 0; stage < 25; stage += 1) {
      intents.push(
        {
          id: `stage-${stage}-d1`,
          from: {
            kind: "endpoint",
            endpoint: {
              kind: "terminal",
              instanceId: `M${stage}_1`,
              pinName: "D",
            },
          },
          to: {
            kind: "endpoint",
            endpoint: {
              kind: "terminal",
              instanceId: `R${stage}_1`,
              pinName: "2",
            },
          },
        },
        {
          id: `stage-${stage}-d2`,
          from: {
            kind: "endpoint",
            endpoint: {
              kind: "terminal",
              instanceId: `M${stage}_2`,
              pinName: "D",
            },
          },
          to: {
            kind: "endpoint",
            endpoint: {
              kind: "terminal",
              instanceId: `R${stage}_2`,
              pinName: "2",
            },
          },
        },
        {
          id: `stage-${stage}-tail`,
          from: {
            kind: "endpoint",
            endpoint: {
              kind: "terminal",
              instanceId: `M${stage}_1`,
              pinName: "S",
            },
          },
          to: {
            kind: "endpoint",
            endpoint: {
              kind: "terminal",
              instanceId: `M${stage}_2`,
              pinName: "S",
            },
          },
        },
      );
      if (stage % 5 > 0) {
        intents.push({
          id: `stage-${stage}-link`,
          from: {
            kind: "endpoint",
            endpoint: {
              kind: "terminal",
              instanceId: `M${stage - 1}_2`,
              pinName: "D",
            },
          },
          to: {
            kind: "endpoint",
            endpoint: {
              kind: "terminal",
              instanceId: `M${stage}_1`,
              pinName: "G",
            },
          },
        });
      }
    }
    const batch = planWireBatch(stageDoc, resolver, intents, {
      keepClear: true,
    });
    expect(typeof batch).not.toBe("string");
    if (typeof batch === "string") return;

    const committed = executeTransaction(
      stageDoc,
      {
        transactionId: "scaling-multi-stage",
        documentId: stageDoc.id,
        expectedRevision: stageDoc.revision,
        actor: { kind: "agent", id: "scaling-test" },
        edits: batch.edits,
      },
      { symbolResolver: resolver },
    );
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(committed.document.routes.length).toBeGreaterThanOrEqual(
      intents.length,
    );

    // Verify exact edit and note parity against non-incremental single-intent replay
    // on a multi-stage slice.
    const parityDoc = createMultiStageBatchDoc(8);
    const parityIntents = intents.filter((_, idx) => idx < 28);
    const incremental = planWireBatch(parityDoc, resolver, parityIntents, {
      keepClear: true,
    });
    expect(typeof incremental).not.toBe("string");
    if (typeof incremental === "string") return;
    const reference = replaySingleIntents(parityDoc, parityIntents);
    expect(incremental.edits).toStrictEqual(reference.edits);
    expect(incremental.notes ?? []).toStrictEqual(reference.notes);
  });

  it("preserves exact parity across route splits, merge_nets, and clear_mos_bulk_default in one batch", () => {
    // 1. Route split + crossing order parity
    const splitProject = createEmptyProject("split-order", "Split order");
    const splitDoc = splitProject.documents[0]!;
    splitDoc.nets.push(
      { id: "n-top", terminals: [] },
      { id: "n-bot", terminals: [] },
    );
    splitDoc.junctions.push(
      {
        id: "jt-l",
        netId: "n-top",
        position: { x: 100, y: 100 },
        role: "route-anchor",
      },
      {
        id: "jt-r",
        netId: "n-top",
        position: { x: 300, y: 100 },
        role: "route-anchor",
      },
      {
        id: "jb-l",
        netId: "n-bot",
        position: { x: 100, y: 180 },
        role: "route-anchor",
      },
      {
        id: "jb-r",
        netId: "n-bot",
        position: { x: 300, y: 180 },
        role: "route-anchor",
      },
    );
    splitDoc.routes.push(
      createRoutePath({
        id: "r-top",
        netId: "n-top",
        start: { kind: "junction", junctionId: "jt-l" },
        end: { kind: "junction", junctionId: "jt-r" },
        bends: [],
        modes: ["manual"],
      }),
      createRoutePath({
        id: "r-bot",
        netId: "n-bot",
        start: { kind: "junction", junctionId: "jb-l" },
        end: { kind: "junction", junctionId: "jb-r" },
        bends: [],
        modes: ["manual"],
      }),
    );
    splitDoc.instances.push(
      {
        id: "R_tap",
        reference: "R1",
        symbolId: "resistor",
        placement: {
          position: { x: 240, y: 0 },
          rotation: 0,
          mirror: "none",
        },
      },
      {
        id: "R_a",
        reference: "R2",
        symbolId: "resistor",
        placement: {
          position: { x: 140, y: 0 },
          rotation: 0,
          mirror: "none",
        },
      },
      {
        id: "R_b",
        reference: "R3",
        symbolId: "resistor",
        placement: {
          position: { x: 140, y: 260 },
          rotation: 0,
          mirror: "none",
        },
      },
    );
    const splitIntents: WireIntent[] = [
      {
        id: "w-tap",
        from: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "R_tap", pinName: "2" },
        },
        to: { kind: "wire-at", point: { x: 240, y: 100 } },
      },
      {
        id: "w-cross",
        from: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "R_a", pinName: "2" },
        },
        to: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "R_b", pinName: "1" },
        },
      },
    ];
    const splitInc = planWireBatch(splitDoc, resolver, splitIntents, {
      keepClear: true,
    });
    if (typeof splitInc === "string")
      throw new Error(`splitInc refused: ${splitInc}`);
    const splitRef = replaySingleIntents(splitDoc, splitIntents);
    expect(splitInc.edits).toStrictEqual(splitRef.edits);
    expect(splitInc.notes ?? []).toStrictEqual(splitRef.notes);
    expect(
      (splitInc.notes ?? []).some((note) => note.code === "WIRE_CROSSES"),
    ).toBe(true);

    // 2. merge_nets inside a batch
    const mergeProject = createEmptyProject("merge-nets", "Merge nets");
    const mergeDoc = mergeProject.documents[0]!;
    mergeDoc.instances.push(
      {
        id: "R1",
        reference: "R1",
        symbolId: "resistor",
        placement: {
          position: { x: 100, y: 100 },
          rotation: 0,
          mirror: "none",
        },
      },
      {
        id: "R2",
        reference: "R2",
        symbolId: "resistor",
        placement: {
          position: { x: 260, y: 100 },
          rotation: 0,
          mirror: "none",
        },
      },
      {
        id: "R3",
        reference: "R3",
        symbolId: "resistor",
        placement: {
          position: { x: 260, y: 220 },
          rotation: 0,
          mirror: "none",
        },
      },
    );
    mergeDoc.nets.push(
      {
        id: "n1",
        terminals: [{ instanceId: "R1", pinName: "2" }],
      },
      {
        id: "n2",
        terminals: [
          { instanceId: "R2", pinName: "1" },
          { instanceId: "R3", pinName: "1" },
        ],
      },
    );
    mergeDoc.routes.push(
      createRoutePath({
        id: "r-n2",
        netId: "n2",
        start: { kind: "terminal", instanceId: "R2", pinName: "1" },
        end: { kind: "terminal", instanceId: "R3", pinName: "1" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const mergeIntents: WireIntent[] = [
      {
        id: "w-merge",
        from: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "R1", pinName: "2" },
        },
        to: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "R2", pinName: "1" },
        },
      },
      {
        id: "w-after-merge",
        from: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "R1", pinName: "1" },
        },
        to: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "R3", pinName: "2" },
        },
      },
    ];
    const mergeInc = planWireBatch(mergeDoc, resolver, mergeIntents, {
      keepClear: true,
    });
    if (typeof mergeInc === "string")
      throw new Error(`mergeInc refused: ${mergeInc}`);
    const mergeRef = replaySingleIntents(mergeDoc, mergeIntents);
    expect(mergeInc.edits).toStrictEqual(mergeRef.edits);
    expect(mergeInc.notes ?? []).toStrictEqual(mergeRef.notes);
    expect(mergeInc.edits.some((edit) => edit.kind === "set_route_path")).toBe(
      true,
    );

    // Directly verify BatchClearanceState preserves route order and net membership on merge_nets.
    const mergeDraft = createContactPlanningDraft(mergeDoc, resolver);
    const mergeState = createBatchClearanceState(mergeDraft.document, resolver);
    const orderBefore = mergeState.routeOrderById.get("r-n2");
    const mergeEdit: SchematicEdit = {
      kind: "merge_nets",
      targetNetId: "n1",
      sourceNetId: "n2",
    };
    mergeDraft.apply(mergeEdit);
    mergeState.onEditApplied(mergeDraft.document, mergeEdit);
    expect(mergeState.routeOrderById.get("r-n2")).toBe(orderBefore);
    expect(mergeState.routesByBaseNetId.get("n1")?.has("r-n2")).toBe(true);
    expect(mergeState.routesByBaseNetId.has("n2")).toBe(false);

    // 3. clear_mos_bulk_default inside a batch
    const bulkProject = createEmptyProject("mos-bulk", "MOS bulk");
    const bulkDoc = bulkProject.documents[0]!;
    bulkDoc.instances.push(
      {
        id: "M1",
        reference: "M1",
        symbolId: "nmos",
        placement: {
          position: { x: 200, y: 200 },
          rotation: 0,
          mirror: "none",
        },
        mosBulkBinding: { netId: "vss", origin: "cell-default" },
      },
      {
        id: "R_vss_l",
        reference: "R1",
        symbolId: "resistor",
        placement: { position: { x: 80, y: 200 }, rotation: 0, mirror: "none" },
      },
      {
        id: "R_vss_r",
        reference: "R2",
        symbolId: "resistor",
        placement: {
          position: { x: 340, y: 200 },
          rotation: 0,
          mirror: "none",
        },
      },
    );
    bulkDoc.nets.push({
      id: "vss",
      terminals: [
        { instanceId: "M1", pinName: "B" },
        { instanceId: "R_vss_l", pinName: "2" },
        { instanceId: "R_vss_r", pinName: "1" },
      ],
    });
    const bulkIntents: WireIntent[] = [
      {
        id: "w-bulk-to-source",
        from: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "M1", pinName: "B" },
        },
        to: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "M1", pinName: "S" },
        },
      },
      {
        id: "w-vss-across-m1",
        from: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "R_vss_l", pinName: "2" },
        },
        to: {
          kind: "endpoint",
          endpoint: { kind: "terminal", instanceId: "R_vss_r", pinName: "1" },
        },
      },
    ];
    const bulkInc = planWireBatch(bulkDoc, resolver, bulkIntents, {
      keepClear: true,
    });
    if (typeof bulkInc === "string")
      throw new Error(`bulkInc refused: ${bulkInc}`);
    const bulkRef = replaySingleIntents(bulkDoc, bulkIntents);
    expect(bulkInc.edits).toStrictEqual(bulkRef.edits);
    expect(bulkInc.notes ?? []).toStrictEqual(bulkRef.notes);
    expect(
      bulkInc.edits.some((edit) => edit.kind === "clear_mos_bulk_default"),
    ).toBe(true);
  });

  it("keeps high-fanout contacts, moved label clearance, and indexed visual diagnostics exact", () => {
    const fanoutDoc = createHighFanoutContactDoc(100);
    const fanoutRouting = resolveDocumentRoutingGeometry(fanoutDoc, resolver);
    const spatialIndex = buildDocumentSpatialIndex(fanoutDoc, fanoutRouting);
    const withoutIndex = deriveDocumentContactEvidence(
      fanoutDoc,
      resolver,
      fanoutRouting,
    );
    const withIndex = deriveDocumentContactEvidence(
      fanoutDoc,
      resolver,
      fanoutRouting,
      { spatialIndex },
    );
    expect(withoutIndex.contacts).toStrictEqual(withIndex.contacts);
    // Brute-force check against expected fanout topology (100 junctions + 100 terminals).
    expect(withoutIndex.contacts).toHaveLength(200);
    for (let i = 0; i < 100; i += 1) {
      const junctionContact = withoutIndex.byEndpointKey.get(`junction:J${i}`);
      expect(junctionContact).toBeDefined();
      const expectedRouteIds = [
        `drop-${i}`,
        ...(i > 0 ? [`trunk-${i}`] : []),
        ...(i < 99 ? [`trunk-${i + 1}`] : []),
      ].sort();
      const actualRouteIds = [
        ...new Set(
          junctionContact!.incidents
            .filter((inc) => inc.kind === "route")
            .map((inc) => inc.objectId),
        ),
      ].sort();
      expect(actualRouteIds).toStrictEqual(expectedRouteIds);
    }

    const largeDoc = createLargePerformanceFixture(resolver, {
      instances: 100,
      nets: 60,
      routes: 200,
      junctions: 80,
      annotations: 100,
    }).documents[0]!;
    const legacyVisual = diagnoseVisualQuality(largeDoc, resolver, {
      candidateSearch: "legacy",
    });
    const indexedVisual = diagnoseVisualQuality(largeDoc, resolver, {
      candidateSearch: "indexed",
    });
    expect(indexedVisual).toStrictEqual(legacyVisual);

    const lc = createLabelClearanceContext(largeDoc, resolver);
    const movedDoc = structuredClone(largeDoc);
    const movedById = new Map(movedDoc.annotations.map((a) => [a.id, a]));
    for (let i = 0; i < Math.min(50, lc.visible.length); i += 1) {
      const a = lc.visible[i]!;
      const updated = {
        ...a,
        anchor:
          a.anchor.kind === "free"
            ? {
                ...a.anchor,
                position: {
                  x: a.anchor.position.x + 20,
                  y: a.anchor.position.y,
                },
              }
            : a.anchor.kind === "object"
              ? {
                  ...a.anchor,
                  localOffset: {
                    x: a.anchor.localOffset.x + 20,
                    y: a.anchor.localOffset.y,
                  },
                }
              : {
                  ...a.anchor,
                  normalOffset: a.anchor.normalOffset + 20,
                },
      };
      lc.accept(updated);
      const target = movedById.get(a.id)!;
      target.anchor = updated.anchor;
    }
    const freshLc = createLabelClearanceContext(movedDoc, resolver);
    for (const a of movedDoc.annotations.slice(0, 30)) {
      if (a.visible === false) continue;
      const box = freshLc.measure(a).inkBounds;
      expect(lc.findingsAt(a, box)).toStrictEqual(freshLc.findingsAt(a, box));
    }
  });
});
