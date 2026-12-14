import {
  defaultInstanceLabelPlacement,
  defaultInstanceParameterLabelPlacement,
  resolveDocumentStyleProfile,
  resolveAnnotationPresentation,
} from "@icm/derived";
import {
  createEmptyDocument,
  isSinglePinMarkerSymbol,
  semanticTextDocument,
  type Annotation,
  type Instance,
  type SchematicDocument,
} from "@icm/model";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { executeTransaction } from "./transaction.js";

const resolver = new InMemorySymbolResolver(builtInSymbols);
const origin = { x: 100, y: 100 };

function transform(document: SchematicDocument, edit: object) {
  const result = executeTransaction(
    document,
    {
      transactionId: "turn-" + document.revision,
      documentId: document.id,
      expectedRevision: document.revision,
      actor: { kind: "human", id: "transform-test" },
      edits: [{ instanceId: "part", ...edit }],
    },
    { symbolResolver: resolver },
  );
  if (!result.ok)
    throw new Error(result.diagnostics[0]?.message ?? result.error.message);
  return result.document;
}

function part(symbolId: string, symbolVariantId?: string) {
  const document = createEmptyDocument("transform", "Transform");
  const instance: Instance = {
    id: "part",
    symbolId,
    symbolVariantId,
    placement: { position: origin, rotation: 0, mirror: "none" },
  };
  if (!isSinglePinMarkerSymbol(symbolId))
    instance.reference = symbolId === "fuse" ? "F1" : "X1";
  if (symbolId === "fuse")
    instance.netlist = {
      binding: { kind: "primitive", deviceClass: "resistor" },
      parameters: { value: "10m" },
    };
  if (symbolId === "port" || symbolId === "port-filled") {
    document.netlist!.terminals.push({
      id: "terminal",
      name: "IN",
      direction: "input",
      netId: "input",
      interfaceInstanceIds: [instance.id],
    });
    document.nets.push({
      id: "input",
      terminals: [{ instanceId: instance.id, pinName: "P" }],
    });
  }
  document.instances.push(instance);
  return { document, instance };
}

function referenceSeat(document: SchematicDocument) {
  const instance = document.instances[0]!;
  return defaultInstanceLabelPlacement(
    instance,
    resolver.resolve(instance.symbolId, instance.symbolVariantId)!,
    resolveDocumentStyleProfile(document.presentation),
    document.presentation.grid,
    "reference",
  );
}

function addLabel(
  document: SchematicDocument,
  seat: {
    position: { x: number; y: number };
    alignment: Annotation["alignment"];
  },
  label: Pick<Annotation, "kind" | "content" | "binding">,
) {
  document.annotations.push({
    ...label,
    id: "label",
    anchor: {
      kind: "object",
      objectId: "part",
      localOffset: {
        x: seat.position.x - origin.x,
        y: seat.position.y - origin.y,
      },
      fallbackPosition: seat.position,
    },
    alignment: seat.alignment,
    rotation: 0,
    locked: false,
  });
}

function location(document: SchematicDocument) {
  const annotation = document.annotations[0]!;
  if (annotation.anchor.kind !== "object") throw new Error("Label detached");
  expect(annotation.anchor.objectId).toBe("part");
  return {
    position: {
      x: origin.x + annotation.anchor.localOffset.x,
      y: origin.y + annotation.anchor.localOffset.y,
    },
    alignment: annotation.alignment,
    rotation: annotation.rotation,
  };
}

function inkCenterY(document: SchematicDocument) {
  const { bounds } = resolveAnnotationPresentation(
    document,
    resolver,
    document.annotations[0]!,
    resolveDocumentStyleProfile(document.presentation),
  );
  return bounds.y + bounds.height / 2;
}

const symbols = builtInSymbols.flatMap(({ id, variants }) => [
  { name: id, id, variant: undefined },
  ...(variants ?? []).map(({ id: variant }) => ({
    name: id + "/" + variant,
    id,
    variant,
  })),
]);

describe("transforming one placed device", () => {
  it.each(symbols)(
    "$name keeps its reference attached across quarter turns and both reflections",
    ({ id, variant }) => {
      const { document } = part(id, variant);
      const initialSeat = isSinglePinMarkerSymbol(id)
        ? null
        : referenceSeat(document);
      if (initialSeat)
        addLabel(document, initialSeat, {
          kind: "instance-label",
          binding: { kind: "instance-reference", instanceId: "part" },
        });
      const original = initialSeat ? location(document) : null;
      let turned = document;
      for (const rotation of [90, 180, 270, 0]) {
        const before = original ? location(turned) : null;
        turned = transform(turned, { kind: "rotate_instance", rotation });
        expect(turned.instances[0]!.placement?.rotation).toBe(rotation);
        if (before) {
          const label = location(turned);
          expect(label.rotation).toBe(0);
          // The fuse can retain a seat chosen for clearance after the first turn.
          if (id !== "fuse" || rotation === 90)
            expect(label).toEqual({ ...referenceSeat(turned), rotation: 0 });
        }
      }
      for (const mirror of ["horizontal", "vertical"] as const) {
        const reflected = transform(document, {
          kind: "mirror_instance",
          mirror,
        });
        expect(reflected.instances[0]!.placement?.mirror).toBe(mirror);
        if (original) {
          const reflectedLabel = location(reflected);
          expect(reflectedLabel.rotation).toBe(0);
          if (mirror === "horizontal")
            expect(reflectedLabel.position).toEqual({
              x: 200 - original.position.x,
              y: original.position.y,
            });
          else {
            const before = inkCenterY(document) - origin.y;
            const after = inkCenterY(reflected) - origin.y;
            // Readable lettering retains its baseline under reflection. Check
            // the mirrored side when the original ink clears that baseline.
            if (Math.abs(before) > 8) expect(before * after).toBeLessThan(0);
            expect(Math.abs(before + after)).toBeLessThanOrEqual(8);
          }
        }
        const restored = transform(reflected, {
          kind: "mirror_instance",
          mirror: "none",
        });
        if (original) {
          const restoredLabel = location(restored);
          expect(restoredLabel.alignment).toBe(original.alignment);
          expect(restoredLabel.position.x).toBe(original.position.x);
          expect(
            Math.abs(restoredLabel.position.y - original.position.y),
          ).toBeLessThanOrEqual(1);
        }
      }
    },
  );

  it("reflects a hand-placed label in screen space and keeps the lettering upright", () => {
    const { document } = part("resistor");
    addLabel(
      document,
      { position: { x: 170, y: 40 }, alignment: "start" },
      {
        kind: "instance-label",
        content: semanticTextDocument("Custom", "instance-label"),
      },
    );
    const next = transform(document, {
      kind: "mirror_instance",
      mirror: "horizontal",
    });
    expect(location(next)).toEqual({
      position: { x: 30, y: 40 },
      alignment: "end",
      rotation: 0,
    });
  });

  it("moves a default resistor label to the opposite side of a quarter-turned body", () => {
    const { document } = part("resistor");
    const turned = transform(document, {
      kind: "rotate_instance",
      rotation: 90,
    });
    addLabel(turned, referenceSeat(turned)!, {
      kind: "instance-label",
      binding: { kind: "instance-reference", instanceId: "part" },
    });
    const reflected = transform(turned, {
      kind: "mirror_instance",
      mirror: "vertical",
    });
    expect(inkCenterY(turned)).toBeGreaterThan(origin.y);
    expect(inkCenterY(reflected)).toBeLessThan(origin.y);
  });

  it("moves a custom label to the opposite side under vertical reflection", () => {
    const { document } = part("resistor");
    addLabel(
      document,
      { position: { x: 170, y: 40 }, alignment: "start" },
      {
        kind: "instance-label",
        content: semanticTextDocument("Custom", "instance-label"),
      },
    );
    const reflected = transform(document, {
      kind: "mirror_instance",
      mirror: "vertical",
    });
    expect(location(reflected)).toMatchObject({
      position: { x: 170 },
      alignment: "start",
      rotation: 0,
    });
    expect(location(reflected).position.y).toBeGreaterThan(150);
  });

  it("keeps a named T-coil parameter on its own seat after a quarter turn", () => {
    const { document, instance } = part("tcoil");
    const seat = (current: SchematicDocument, device: Instance) =>
      defaultInstanceParameterLabelPlacement(
        device,
        resolver.resolve("tcoil")!,
        resolveDocumentStyleProfile(current.presentation),
        current.presentation.grid,
        "k",
        resolver,
      );
    addLabel(document, seat(document, instance)!, {
      kind: "instance-value",
      binding: { kind: "instance-value", instanceId: "part", parameter: "k" },
    });
    const turned = transform(document, {
      kind: "rotate_instance",
      rotation: 90,
    });
    expect(location(turned)).toEqual({
      ...seat(turned, turned.instances[0]!),
      rotation: 0,
    });
  });
});
