import { resolveDocumentLogicalNets } from "@icm/derived";
import { createEmptyProject, createRoutePath } from "@icm/model";
import { expect, it } from "vitest";
import { EditorDocumentController } from "../../document/document-controller";
import {
  constructVddRailEdits,
  planVddRailEdits,
} from "../component-insert/vdd-rail";
import {
  applyProjectCopyPlacement,
  captureProjectCopy,
  planProjectCopyPlacement,
} from "./project-copy";
import { copyPlacementSubject } from "./copy-placement";
import { clipboardPreviewDocument } from "./clipboard-preview";
import { EMPTY_VISUAL_SELECTION } from "../selection/visual-selection";
import {
  decodeCircuitClipboard,
  encodeCircuitClipboard,
} from "./system-clipboard";

function tappedRail(vertical = false) {
  const project = createEmptyProject("rails", "Rails");
  project.documents[0]!.instances = [0, 1, 2, 3].map((index) => ({
    id: `R${index + 1}`,
    symbolId: "resistor",
    placement: {
      position: vertical
        ? { x: index < 2 ? 100 : 300, y: index % 2 === 0 ? 100 : 200 }
        : { x: index % 2 === 0 ? 100 : 200, y: index < 2 ? 120 : 320 },
      rotation: vertical ? 90 : 0,
      mirror: "none",
    },
  }));
  const editor = new EditorDocumentController(project);
  const rail = planVddRailEdits(
    editor.document,
    {
      instanceId: "VDD1",
      start: vertical ? { x: 120, y: 50 } : { x: 50, y: 100 },
      end: vertical ? { x: 120, y: 250 } : { x: 250, y: 100 },
      ...(vertical ? { netName: "AVDD", scope: "global" } : {}),
    },
    editor.resolver,
  );
  if (!rail.ok) throw new Error(rail.message);
  const drawn = editor.transact(rail.edits);
  if (!drawn.ok) throw new Error(drawn.error.message);
  return editor;
}

it.each([0, 1, 2])(
  "copies the whole rail from segment %i and attaches both destination pins in one undo",
  (index) => {
    const editor = tappedRail();
    const { project, document, resolver } = editor;
    const copy = captureProjectCopy(project, document, {
      ...EMPTY_VISUAL_SELECTION,
      routeIds: [document.routes[index]!.id],
    })!;
    const offset = { x: 0, y: 200 };
    expect(copyPlacementSubject(copy)).toBe("Power Rail");
    const ghost = clipboardPreviewDocument(
      document,
      copy,
      offset,
      [],
      resolver,
    );
    expect(ghost.routes).toHaveLength(3);
    expect(ghost.annotations).toMatchObject([{ kind: "power-label" }]);
    const plan = planProjectCopyPlacement(project, document, copy, offset, 1);
    const result = editor.dispatchProjectTransaction({
      transactionId: "paste",
      projectId: project.id,
      expectedStructureRevision: project.structureRevision,
      actor: { kind: "human", id: "test" },
      edits: plan.edits,
    });
    if (!result.ok) throw new Error(result.error.message);
    const after = editor.document;
    expect(after.routes).toHaveLength(6);
    expect(after.routes).toEqual(expect.arrayContaining(document.routes));
    expect(after.nets).toEqual(expect.arrayContaining(document.nets));
    expect(after.instances).toEqual(document.instances);
    const pasted = after.nets.find(
      (net) => net.id !== document.routes[0]!.netId,
    )!;
    expect(pasted.terminals).toEqual(
      expect.arrayContaining([
        { instanceId: "R3", pinName: "1" },
        { instanceId: "R4", pinName: "1" },
      ]),
    );
    expect(pasted.terminals).toHaveLength(2);
    expect(
      resolveDocumentLogicalNets(after).byBaseNetId.get(pasted.id),
    ).toMatchObject({ name: "VDD", scope: "local", powerDomain: "vdd" });
    expect(editor.transact([{ kind: "undo" }]).ok).toBe(true);
    expect(editor.document.routes).toEqual(document.routes);
    expect(editor.document.nets).toEqual(document.nets);
    expect(editor.transact([{ kind: "redo" }]).ok).toBe(true);
    expect(editor.document.routes).toEqual(after.routes);
    expect(editor.document.nets).toEqual(after.nets);
  },
);

it("copies only one continuous vertical rail through the system clipboard, even with several segments and one tap selected", () => {
  const editor = tappedRail(true);
  const { netId } = editor.document.routes[0]!;
  const tap = editor.document.junctions.find((j) => j.position.y === 100)!;
  const added = editor.transact([
    ...constructVddRailEdits({
      instanceId: "VDD2",
      netId,
      scope: "global",
      netName: "AVDD",
      start: { x: 120, y: 400 },
      end: { x: 120, y: 600 },
    }),
    {
      kind: "add_junction",
      junctionId: "branch-end",
      netId,
      position: { x: 200, y: 100 },
    },
    {
      kind: "set_route_path",
      route: createRoutePath({
        id: "branch",
        netId,
        start: { kind: "junction", junctionId: tap.id },
        end: { kind: "junction", junctionId: "branch-end" },
        bends: [],
        modes: ["manual"],
      }),
    },
  ]);
  if (!added.ok) throw new Error(added.error.message);
  const { project, document } = editor;
  const wireText = encodeCircuitClipboard(project, document, {
    ...EMPTY_VISUAL_SELECTION,
    routeIds: [document.routes[1]!.id, document.routes[2]!.id],
    junctionIds: [tap.id],
  })!;
  const clipboard = decodeCircuitClipboard(wireText)!;
  const blank = createEmptyProject("target", "Target");
  const placed = applyProjectCopyPlacement(
    planProjectCopyPlacement(
      blank,
      blank.documents[0]!,
      clipboard,
      { x: 400, y: 0 },
      1,
    ),
  ).documents[0]!;
  expect(placed.instances).toEqual([]);
  expect(placed.routes.map((r) => r.presentation)).toEqual([
    "power-rail",
    "power-rail",
    "power-rail",
  ]);
  expect(placed.junctions).toHaveLength(4);
  expect(placed.junctions.map((j) => j.position)).toEqual(
    expect.arrayContaining([
      { x: 520, y: 50 },
      { x: 520, y: 100 },
      { x: 520, y: 200 },
      { x: 520, y: 250 },
    ]),
  );
  expect(placed.annotations).toMatchObject([{ kind: "power-label" }]);
  expect(placed.nets).toMatchObject([{ terminals: [] }]);
  expect(resolveDocumentLogicalNets(placed).groups).toMatchObject([
    { name: "AVDD", scope: "global", powerDomain: "vdd" },
  ]);
});

it("rejects placing the end segment's full supply over a ground contact atomically", () => {
  const { project, document } = tappedRail();
  const copy = captureProjectCopy(project, document, {
    ...EMPTY_VISUAL_SELECTION,
    routeIds: [document.routes[0]!.id],
  })!;
  const target = createEmptyProject("grounded", "Grounded");
  const sheet = target.documents[0]!;
  sheet.instances.push({
    id: "G1",
    symbolId: "ground",
    placement: { position: { x: 200, y: 310 }, rotation: 0, mirror: "none" },
  });
  sheet.nets.push({
    id: "gnd",
    terminals: [{ instanceId: "G1", pinName: "0" }],
  });
  sheet.connectivityEvidence.push({
    kind: "name-claim",
    id: "ground-claim",
    netId: "gnd",
    name: "0",
    scope: "global",
    powerDomain: "ground",
    owner: { kind: "power-marker", objectId: "G1" },
  });
  const snapshot = structuredClone(target);
  expect(() =>
    planProjectCopyPlacement(target, sheet, copy, { x: 0, y: 200 }, 1),
  ).toThrow(/power.*domain|incompatible|conflict/iu);
  expect(target).toEqual(snapshot);
});
