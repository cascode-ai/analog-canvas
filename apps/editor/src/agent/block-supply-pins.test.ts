import { describe, expect, it } from "vitest";
import { createAgentCircuitService } from "@icm/agent-adapter";
import {
  createEmptyProject,
  routeEndpoints,
  SUPPLY_PINS_HIDDEN_VARIANT_ID,
} from "@icm/model";
import { createDesignNetlistExport } from "@icm/netlist";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  drawnPinNames,
  withProjectComponentDefinitions,
} from "@icm/symbols";
import { AgentSessionClient } from "../../../../packages/agent-client/src/session-client";
import { FakeAgentHttp } from "../../../../packages/agent-client/src/test-support/fake-relay";
import { EditorDocumentController } from "../document/document-controller";
import { BrowserAgentHost } from "./browser-agent-host";

/** One editor, reached by an Agent client that sends it action lists. */
async function editor() {
  const project = createEmptyProject("project-1", "PLL");
  project.documents[0]!.id = "main";
  project.topDocumentId = "main";
  const controller = new EditorDocumentController(project);
  const service = createAgentCircuitService({
    agentId: "test",
    host: new BrowserAgentHost(controller),
    permissions: {
      snapshot: true,
      render: true,
      sourceSpans: false,
      semanticControl: false,
      edit: { geometry: true, connectivity: true, presentation: true },
    },
  });
  const http = new FakeAgentHttp();
  http.circuitHandler = async ({ request }) => service.handle(request);
  const client = new AgentSessionClient({ http });
  await client.connect("session-1.code");
  const apply = async (actions: unknown[], documentId?: string) => {
    const report = await client.applyActions(
      actions,
      documentId ? { documentId } : {},
    );
    expect(report.ok, report.message).toBe(true);
    return report;
  };
  return { controller, client, apply };
}

const pin = (instance: string, name: string) => ({
  kind: "pin",
  instance: { kind: "instance", id: instance },
  pin: name,
});
const place = (
  symbol: string,
  id: string,
  reference: string,
  x: number,
  y: number,
  extra: Record<string, unknown> = {},
) => ({
  kind: "place-component",
  symbol,
  id,
  reference,
  position: { x, y },
  ...extra,
});

/**
 * A block-diagram Cell "blk": a signal path in to out, and the supplies it
 * draws as Cell Pins: vdda and vddd (VDD Power) and vssa (Named Ground).
 */
async function withBlockCell() {
  const harness = await editor();
  await harness.apply([{ kind: "create-cell", id: "blk", name: "blk" }]);
  await harness.apply(
    [
      place("port", "Pin", "in", 0, 100, { direction: "input" }),
      place("port", "Pout", "out", 400, 100, {
        direction: "output",
        mirror: "horizontal",
      }),
      place("resistor", "R1", "R1", 200, 100, { rotation: 270 }),
      place("vdd-port", "Pvdda", "vdda", 100, 0),
      place("vdd-port", "Pvddd", "vddd", 300, 0),
      place("named-ground", "Pvssa", "vssa", 200, 300),
      place("resistor", "R2", "R2", 200, 200),
      { kind: "connect", from: pin("Pin", "P"), to: pin("R1", "1") },
      { kind: "connect", from: pin("R1", "2"), to: pin("Pout", "P") },
      { kind: "connect", from: pin("Pvdda", "P"), to: pin("R2", "1") },
      { kind: "connect", from: pin("R2", "2"), to: pin("Pvssa", "P") },
    ],
    "blk",
  );
  return harness;
}

function netlistOf(controller: EditorDocumentController): string {
  const exported = createDesignNetlistExport(controller.project, {
    format: "spice",
  });
  expect(exported.status, JSON.stringify(exported)).toBe("ready");
  return exported.status === "ready" ? exported.file.text : "";
}

/** An X call's nodes by the Cell's Pin names, as the .subckt line lists them. */
function callNodes(text: string, reference: string): Record<string, string> {
  const pins = /^\.subckt blk (.+)$/imu.exec(text)?.[1]?.split(" ") ?? [];
  const nodes =
    new RegExp(`^${reference} (.+) blk$`, "mu").exec(text)?.[1]?.split(" ") ??
    [];
  expect(nodes).toHaveLength(pins.length);
  return Object.fromEntries(pins.map((name, index) => [name, nodes[index]!]));
}

function main(controller: EditorDocumentController) {
  return controller.project.documents.find(({ id }) => id === "main")!;
}

function drawnPins(controller: EditorDocumentController, instanceId: string) {
  const instance = main(controller).instances.find(
    ({ id }) => id === instanceId,
  )!;
  const resolved = createProjectSymbolResolver(
    controller.project,
    builtInSymbols,
  ).resolve(instance.symbolId, instance.symbolVariantId);
  return resolved ? drawnPinNames(resolved) : [];
}

function wiredPins(controller: EditorDocumentController, instanceId: string) {
  return main(controller)
    .routes.flatMap(routeEndpoints)
    .flatMap((end) =>
      end.kind === "terminal" && end.instanceId === instanceId
        ? [end.pinName]
        : [],
    );
}

describe("a Cell's block hides the Pins its Cell draws as supplies (#2855)", () => {
  it("keeps each wired supply on its Net, the netlist unchanged, and shows them again", async () => {
    const { controller, apply, client } = await withBlockCell();
    await apply([
      {
        kind: "place-cell",
        childDocumentId: "blk",
        instanceId: "X1",
        placement: { position: { x: 400, y: 0 }, rotation: 0, mirror: "none" },
      },
      {
        kind: "place-cell",
        childDocumentId: "blk",
        instanceId: "X2",
        placement: {
          position: { x: 400, y: 500 },
          rotation: 0,
          mirror: "none",
        },
      },
      place("port", "Pa", "a", 0, 0, { direction: "input" }),
      place("port", "Pc", "c", 900, 500, {
        direction: "output",
        mirror: "horizontal",
      }),
      place("vdd-port", "VA", "vdda", 200, -300),
      place("vdd-port", "VD", "vddd", 700, -300),
      { kind: "connect", from: pin("Pa", "P"), to: pin("X1", "in") },
      { kind: "connect", from: pin("X1", "out"), to: pin("X2", "in") },
      { kind: "connect", from: pin("X2", "out"), to: pin("Pc", "P") },
      // vdda: X1 straight to its marker, X2 onto X1's pin.
      { kind: "connect", from: pin("X1", "vdda"), to: pin("VA", "P") },
      { kind: "connect", from: pin("X2", "vdda"), to: pin("X1", "vdda") },
      // vddd: both to one marker.
      { kind: "connect", from: pin("X1", "vddd"), to: pin("VD", "P") },
      { kind: "connect", from: pin("X2", "vddd"), to: pin("VD", "P") },
      // vssa: a labelled stub on each, joined by name alone.
      {
        kind: "connect",
        from: pin("X1", "vssa"),
        to: { kind: "point", x: 300, y: 300 },
      },
      { kind: "add-label", target: pin("X1", "vssa"), text: "vssa" },
      {
        kind: "connect",
        from: pin("X2", "vssa"),
        to: { kind: "point", x: 300, y: 800 },
      },
      { kind: "add-label", target: pin("X2", "vssa"), text: "vssa" },
    ]);
    const before = netlistOf(controller);
    for (const id of ["X1", "X2"])
      expect(callNodes(before, id)).toMatchObject({
        vdda: "vdda",
        vddd: "vddd",
        vssa: "vssa",
      });

    await apply([
      {
        kind: "set-instance-display",
        instanceIds: ["X1", "X2"],
        showSupplyPins: false,
      },
    ]);
    for (const id of ["X1", "X2"]) {
      expect(drawnPins(controller, id).sort()).toEqual(["in", "out"]);
      expect(wiredPins(controller, id).sort()).toEqual(["in", "out"]);
    }
    expect(netlistOf(controller)).toBe(before);
    // The project saves and reads the hidden block as drawn.
    const saved = withProjectComponentDefinitions(controller.project);
    const hidden = saved.componentDefinitions
      ?.flatMap(({ symbol }) => symbol.variants)
      .find(({ id }) => id === SUPPLY_PINS_HIDDEN_VARIANT_ID);
    expect([...(hidden?.hiddenPinNames ?? [])].sort()).toEqual([
      "vdda",
      "vddd",
      "vssa",
    ]);
    // A hidden supply takes its Net in Properties; a wire is refused with
    // the way to show it.
    const refused = await client.applyActions([
      { kind: "connect", from: pin("X1", "vddd"), to: pin("VD", "P") },
    ]);
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("showSupplyPins");

    await apply([
      {
        kind: "set-instance-display",
        instanceIds: ["X1", "X2"],
        showSupplyPins: true,
      },
    ]);
    for (const id of ["X1", "X2"])
      expect(drawnPins(controller, id).sort()).toEqual([
        "in",
        "out",
        "vdda",
        "vddd",
        "vssa",
      ]);
    expect(netlistOf(controller)).toBe(before);
    // Unused, the variant is not saved.
    expect(
      withProjectComponentDefinitions(
        controller.project,
      ).componentDefinitions?.some(({ symbol }) =>
        symbol.variants.some(({ id }) => id === SUPPLY_PINS_HIDDEN_VARIANT_ID),
      ),
    ).toBe(false);
  });

  it("gives an unwired hidden supply the caller's Net of its name, else the rail's Auto", async () => {
    const { controller, apply } = await withBlockCell();
    await apply([
      {
        kind: "place-cell",
        childDocumentId: "blk",
        instanceId: "X1",
        placement: { position: { x: 400, y: 0 }, rotation: 0, mirror: "none" },
      },
      place("port", "Pa", "a", 0, 0, { direction: "input" }),
      place("port", "Pc", "c", 900, 0, {
        direction: "output",
        mirror: "horizontal",
      }),
      place("vdd-port", "VA", "vdda", 200, -300),
      place("vdd-port", "VD", "vddd", 700, -300),
      {
        kind: "place-component",
        symbol: "ground",
        id: "G",
        position: { x: 400, y: 400 },
      },
      { kind: "connect", from: pin("Pa", "P"), to: pin("X1", "in") },
      { kind: "connect", from: pin("X1", "out"), to: pin("Pc", "P") },
      {
        kind: "set-instance-display",
        instanceIds: ["X1"],
        showSupplyPins: false,
      },
    ]);
    // By name where the caller has the Net; vssa, with none, takes the one
    // ground drawn, which a Cell printed as a subcircuit passes as its pin
    // VSS.
    expect(callNodes(netlistOf(controller), "X1")).toMatchObject({
      vdda: "vdda",
      vddd: "vddd",
      vssa: "VSS",
    });
    await apply([
      {
        kind: "set-terminal-net",
        target: { kind: "instance", id: "X1" },
        pin: "vddd",
        net: { kind: "net", name: "vdda" },
      },
    ]);
    expect(callNodes(netlistOf(controller), "X1").vddd).toBe("vdda");
    await apply([
      {
        kind: "set-terminal-net",
        target: { kind: "instance", id: "X1" },
        pin: "vddd",
        net: null,
      },
    ]);
    expect(callNodes(netlistOf(controller), "X1").vddd).toBe("vddd");
  });

  it("refuses a block whose Cell draws no supply", async () => {
    const { apply, client } = await editor();
    await apply([{ kind: "create-cell", id: "sig", name: "sig" }]);
    await apply(
      [
        place("port", "Pin", "in", 0, 0, { direction: "input" }),
        place("port", "Pvdd", "VDD", 100, 0, { direction: "inout" }),
      ],
      "sig",
    );
    await apply([
      {
        kind: "place-cell",
        childDocumentId: "sig",
        instanceId: "X1",
        placement: { position: { x: 400, y: 0 }, rotation: 0, mirror: "none" },
      },
    ]);
    const refused = await client.applyActions([
      {
        kind: "set-instance-display",
        instanceIds: ["X1"],
        showSupplyPins: false,
      },
    ]);
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("has no supply pins to show");
  });
});
