import { deviceDescriptor } from "@icm/devices";
import {
  createEmptyDocument,
  createEmptyProject,
  createRoutePath,
  isSinglePinMarkerSymbol,
  type CircuitProject,
  type Instance,
} from "@icm/model";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  hierarchicalSymbolId,
  withProjectComponentDefinitions,
} from "@icm/symbols";
import { renderDocumentSvg } from "@icm/render-svg";
import { expect, it } from "vitest";
import { placedInstanceNetlist } from "../component-insert/placed-instance-netlist";

import {
  applyProjectCopyPlacement,
  captureProjectCopy,
  planProjectCopyPlacement,
} from "./project-copy";
import {
  encodeCircuitClipboard,
  decodeCircuitClipboard,
} from "./system-clipboard";

function resistor(id: string, y: number): Instance {
  return {
    id,
    reference: id,
    symbolId: "resistor",
    placement: { position: { x: 0, y }, rotation: 0, mirror: "none" },
    netlist: {
      binding: { kind: "primitive", deviceClass: "resistor" },
      parameters: { value: "1k" },
    },
  };
}

function selection(project: CircuitProject) {
  const document = project.documents[0]!;
  return {
    instanceIds: document.instances.map(({ id }) => id),
    routeIds: document.routes.map(({ id }) => id),
    junctionIds: [],
    annotationIds: [],
    draftingIds: [],
  };
}

function pasteAcrossProjects(source: CircuitProject) {
  const text = encodeCircuitClipboard(
    source,
    source.documents[0]!,
    selection(source),
  );
  if (!text) throw new Error("Could not write the circuit clipboard");
  const clipboard = decodeCircuitClipboard(text);
  if (!clipboard) throw new Error("Could not read the circuit clipboard");
  const destination = createEmptyProject("destination", "Destination");
  return applyProjectCopyPlacement(
    planProjectCopyPlacement(
      destination,
      destination.documents[0]!,
      clipboard,
      { x: 100, y: 100 },
      1,
    ),
  );
}

function seriesPair() {
  const source = createEmptyProject("source", "Source");
  const sheet = source.documents[0]!;
  sheet.instances.push(resistor("R1", 0), resistor("R2", 100));
  sheet.presentation.styleOverrides = {
    wireStrokeScale: 1.5,
    symbolStrokeScale: 2,
  };
  const a = { instanceId: "R1", pinName: "2" };
  const b = { instanceId: "R2", pinName: "1" };
  sheet.nets.push({ id: "series", terminals: [a, b] });
  sheet.routes.push(
    createRoutePath({
      id: "link",
      netId: "series",
      start: { kind: "terminal", ...a },
      end: { kind: "terminal", ...b },
      bends: [],
      modes: ["manual"],
    }),
  );
  return source;
}

it("carries a whole wired circuit through the system clipboard with its connections and drawing widths", () => {
  const source = seriesPair();
  const copy = pasteAcrossProjects(source);
  const sheet = copy.documents[0]!;
  expect(sheet.instances).toHaveLength(2);
  expect(sheet.routes).toHaveLength(1);
  const shared = sheet.nets.find((net) => net.id === sheet.routes[0]!.netId);
  expect(shared?.terminals).toEqual(
    expect.arrayContaining([
      { instanceId: sheet.instances[0]!.id, pinName: "2" },
      { instanceId: sheet.instances[1]!.id, pinName: "1" },
    ]),
  );
  expect(shared?.terminals).toHaveLength(2);

  const widths = (project: CircuitProject) => {
    const svg = renderDocumentSvg(
      project.documents[0]!,
      createProjectSymbolResolver(project, builtInSymbols),
    );
    return [...svg.matchAll(/\bstroke-width="([^"]+)"/gu)]
      .map(([, width]) => width)
      .sort();
  };
  expect(widths(copy)).toEqual(widths(source));
});

it("copies existing copies in place with fresh object IDs and independent Nets", () => {
  function duplicate(project: CircuitProject, x: number, sequence: number) {
    const document = project.documents[0]!;
    const clipboard = captureProjectCopy(project, document, selection(project));
    if (!clipboard) throw new Error("Could not capture the circuit");
    return applyProjectCopyPlacement(
      planProjectCopyPlacement(
        project,
        document,
        clipboard,
        { x, y: 0 },
        sequence,
      ),
    );
  }

  const doubled = duplicate(seriesPair(), 500, 1);
  const repeated = duplicate(doubled, 1500, 2).documents[0]!;
  const ids = repeated.instances.map(({ id }) => id);
  expect(ids).toHaveLength(8);
  expect(new Set(ids).size).toBe(8);
  expect(ids).toEqual(
    expect.arrayContaining(doubled.documents[0]!.instances.map(({ id }) => id)),
  );
  expect(ids.filter((id) => /_\d+_\d+$|-copy-\d/u.test(id))).toEqual([]);
  expect(repeated.routes).toHaveLength(4);
  expect(new Set(repeated.routes.map(({ netId }) => netId)).size).toBe(4);
});

it.each(["ground", "vdd-port"])(
  "copies a standalone %s marker to a fresh Project",
  (symbolId) => {
    const source = createEmptyProject("power", "Power");
    source.documents[0]!.instances.push({
      id: "marker",
      symbolId,
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    });
    const copy = pasteAcrossProjects(source);
    expect(copy.documents[0]!.instances).toEqual([
      expect.objectContaining({
        symbolId,
        placement: expect.objectContaining({ position: { x: 100, y: 100 } }),
      }),
    ]);
  },
);

it("carries a hierarchical caller and its child body together", () => {
  const source = createEmptyProject("source", "Source");
  const child = createEmptyDocument("bias", "Bias");
  child.instances.push(resistor("R1", 0));
  source.documents.push(child);
  source.documents[0]!.instances.push({
    id: "bias-call",
    reference: "X1",
    symbolId: hierarchicalSymbolId(child.id),
    placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    netlist: {
      binding: { kind: "subcircuit", childDocumentId: child.id },
      parameters: {},
    },
  });

  const copy = pasteAcrossProjects(withProjectComponentDefinitions(source));
  const caller = copy.documents[0]!.instances[0]!;
  const binding = caller.netlist?.binding;
  expect(binding?.kind).toBe("subcircuit");
  if (binding?.kind !== "subcircuit")
    throw new Error("Cell caller lost its child binding");
  const body = copy.documents.find(({ id }) => id === binding.childDocumentId);
  expect(body?.instances).toEqual([
    expect.objectContaining({
      symbolId: "resistor",
      netlist: expect.objectContaining({ parameters: { value: "1k" } }),
    }),
  ]);
});

const changedSymbols = process.env.ICM_GALLERY_COPY_SYMBOLS?.split(",");
const copySubjects = (changedSymbols ?? ["nmos", "npn"]).flatMap((symbolId) => {
  const variants = changedSymbols
    ? (builtInSymbols.find(({ id }) => id === symbolId)?.variants ?? [])
    : [];
  return [
    { symbolId, name: symbolId, variant: undefined },
    ...variants.map(({ id }) => ({
      symbolId,
      name: symbolId + "/" + id,
      variant: id,
    })),
  ];
});
it.each(copySubjects)(
  "round-trips a placed $name through the clipboard",
  ({ symbolId, variant }) => {
    const source = createEmptyProject("source", "Device copy");
    const sheet = source.documents[0]!;
    const netlist = placedInstanceNetlist(symbolId, {});
    const descriptor = deviceDescriptor(symbolId);
    sheet.instances.push({
      id: "part",
      symbolId,
      symbolVariantId: variant,
      netlist,
      ...(isSinglePinMarkerSymbol(symbolId)
        ? {}
        : {
            reference: (descriptor?.referencePrefix ?? "X") + "1",
          }),
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    });
    if (symbolId === "port" || symbolId === "port-filled") {
      sheet.netlist!.terminals.push({
        id: "terminal",
        name: "IN",
        direction: "input",
        netId: "input",
        interfaceInstanceIds: ["part"],
      });
      sheet.nets.push({
        id: "input",
        terminals: [{ instanceId: "part", pinName: "P" }],
      });
    }
    const copy = pasteAcrossProjects(source);
    const device = copy.documents[0]!.instances[0]!;
    expect(device.symbolId).toBe(symbolId);
    expect(device.symbolVariantId).toBe(variant);
    expect(device.netlist?.parameters).toEqual(netlist?.parameters);
    expect(device.placement).toEqual({
      position: { x: 100, y: 100 },
      rotation: 0,
      mirror: "none",
    });
  },
);
