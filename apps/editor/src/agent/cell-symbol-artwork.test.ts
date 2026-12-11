import { describe, expect, it } from "vitest";
import { createAgentCircuitService } from "@icm/agent-adapter";
import { resolveRouteGeometry } from "@icm/derived";
import {
  createEmptyProject,
  flattenRichText,
  routeEndpoints,
} from "@icm/model";
import { createDesignNetlistExport } from "@icm/netlist";
import { hierarchicalSymbolId } from "@icm/symbols";
import { AgentSessionClient } from "../../../../packages/agent-client/src/session-client";
import { FakeAgentHttp } from "../../../../packages/agent-client/src/test-support/fake-relay";
import { EditorDocumentController } from "../document/document-controller";
import { BrowserAgentHost } from "./browser-agent-host";

const pinAt = (
  name: string,
  role: string,
  x: number,
  y: number,
  direction: "north" | "east" | "west",
  /** A named pin's lead, so its name stands inside the body at its end. */
  leadLength?: number,
) => ({
  name,
  role,
  at: { x, y },
  direction,
  presentation: {
    visibility: "visible",
    showName: leadLength !== undefined,
    ...(leadLength !== undefined ? { leadLength, textSizeScale: 0.6 } : {}),
  },
});
const lead = (x1: number, y1: number, x2: number, y2: number) => ({
  kind: "line",
  from: { x: x1, y: y1 },
  to: { x: x2, y: y2 },
});
/** − and + on the left, OUT at the apex, VDD, VB1 and VB2 on the top edge. */
const OPAMP_TRIANGLE = {
  schemaVersion: 1,
  id: "opamp-triangle",
  name: "Opamp",
  viewBox: { x: -60, y: -50, width: 120, height: 90 },
  pins: [
    pinAt("-", "inverting-input", -60, -20, "west"),
    pinAt("+", "non-inverting-input", -60, 20, "west"),
    pinAt("OUT", "output", 60, 0, "east"),
    pinAt("VDD", "inout", -30, -50, "north", 15),
    pinAt("VB1", "input", -10, -50, "north", 25),
    pinAt("VB2", "input", 10, -50, "north", 35),
  ],
  primitives: [
    {
      kind: "polygon",
      points: [
        { x: -40, y: -40 },
        { x: -40, y: 40 },
        { x: 40, y: 0 },
      ],
      fill: "none",
      style: { strokeRole: "emphasis" },
    },
    lead(-60, -20, -40, -20),
    lead(-60, 20, -40, 20),
    lead(40, 0, 60, 0),
    lead(-30, -50, -30, -35),
    lead(-10, -50, -10, -25),
    lead(10, -50, 10, -15),
    lead(-35, -20, -29, -20),
    lead(-35, 20, -29, 20),
    lead(-32, 17, -32, 23),
  ],
  variants: [],
};

/** One editor, reached by an Agent client that sends it action lists. */
async function editor() {
  const project = createEmptyProject("project-1", "LDO");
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

/**
 * AnalogGenie 2224, an LDO: an "Opamp" Cell with Pins VDD, VB1, VB2, INP,
 * INN and OUT, placed in the top Cell with Vref on INP, the feedback divider
 * on INN and OUT on the PMOS pass gate.
 */
async function ldo() {
  const harness = await editor();
  const { apply, controller } = harness;
  const port = (
    reference: string,
    x: number,
    y: number,
    direction: string,
    right = false,
  ) => ({
    kind: "place-component",
    symbol: "port",
    reference,
    position: { x, y },
    direction,
    ...(right ? { mirror: "horizontal" } : {}),
  });
  await apply([{ kind: "create-cell", id: "opamp", name: "Opamp" }]);
  await apply(
    [
      port("INN", 0, 100, "input"),
      port("INP", 0, 200, "input"),
      port("VDD", 100, 0, "inout"),
      port("VB1", 200, 0, "input"),
      port("VB2", 300, 0, "input"),
      port("OUT", 400, 150, "output", true),
    ],
    "opamp",
  );
  await apply([
    {
      kind: "place-cell",
      childDocumentId: "opamp",
      reference: "X1",
      placement: { position: { x: 400, y: 400 } },
    },
  ]);
  await apply([
    {
      kind: "place-component",
      symbol: "voltage-source",
      reference: "VREF",
      position: { x: 200, y: 560 },
      parameters: { dc: "1.2" },
    },
    {
      kind: "place-component",
      symbol: "pmos",
      reference: "M1",
      parameters: { w: "1u", l: "150n" },
      position: { x: 700, y: 300 },
    },
    {
      kind: "place-component",
      symbol: "resistor",
      reference: "R1",
      position: { x: 710, y: 480 },
      parameters: { value: "100k" },
    },
    {
      kind: "place-component",
      symbol: "resistor",
      reference: "R2",
      position: { x: 710, y: 600 },
      parameters: { value: "100k" },
    },
    {
      kind: "place-component",
      symbol: "ground",
      position: { x: 200, y: 680 },
    },
    {
      kind: "place-component",
      symbol: "ground",
      position: { x: 710, y: 700 },
    },
    port("VDD", 600, 160, "inout"),
    port("VB1", 300, 240, "input"),
    port("VB2", 300, 280, "input"),
  ]);
  const main = () =>
    controller.project.documents.find((item) => item.id === "main")!;
  const grounds = () =>
    main().instances.filter((item) => item.symbolId === "ground");
  const id = (name: string) =>
    name.startsWith("GND")
      ? grounds()[Number(name.slice(3)) - 1]!.id
      : main().instances.find(
          (item) =>
            item.reference === name ||
            main().netlist?.terminals.some(
              (terminal) =>
                terminal.name === name &&
                terminal.interfaceInstanceIds.includes(item.id),
            ),
        )!.id;
  const pin = (instance: string, name: string) => ({
    kind: "pin",
    instance: { kind: "instance", id: id(instance) },
    pin: name,
  });
  await apply([{ kind: "set-model", instanceId: id("M1"), model: "pch" }]);
  for (const [from, to] of [
    [pin("VREF", "+"), pin("X1", "INP")],
    [pin("VREF", "-"), pin("GND1", "0")],
    [pin("X1", "OUT"), pin("M1", "G")],
    [pin("VDD", "P"), pin("M1", "S")],
    [pin("X1", "VDD"), pin("VDD", "P")],
    [pin("M1", "D"), pin("R1", "1")],
    [pin("R1", "2"), pin("R2", "1")],
    [pin("X1", "INN"), pin("R2", "1")],
    [pin("R2", "2"), pin("GND2", "0")],
    [pin("X1", "VB1"), pin("VB1", "P")],
    [pin("X1", "VB2"), pin("VB2", "P")],
  ])
    await apply([{ kind: "connect", from, to }]);
  return { ...harness, main, id };
}

describe("an Agent gives a Cell its own artwork (AnalogGenie 2224)", () => {
  it(
    "draws the placed, wired Opamp as a triangle and back; Nets, netlists and wires on pins stay",
    { timeout: 60_000 },
    async () => {
      const { controller, client, apply, main, id } = await ldo();
      const members = () =>
        main()
          .nets.map((net) =>
            net.terminals
              .map((terminal) => `${terminal.instanceId}.${terminal.pinName}`)
              .sort()
              .join(" "),
          )
          .sort();
      const netlist = (format: "spice" | "spectre") => {
        const exported = createDesignNetlistExport(controller.project, {
          format,
        });
        expect(exported.status, JSON.stringify(exported)).toBe("ready");
        return exported.status === "ready" ? exported.file.text : "";
      };
      /** Each X1 wire ends at its pin as drawn, on straight grid runs. */
      const wiresOnPins = () => {
        const document = main();
        const resolver = controller.resolver;
        const instance = document.instances.find(
          (item) => item.id === id("X1"),
        )!;
        const symbol = resolver.resolve(instance.symbolId)!.definition;
        const ends: Record<string, number[]> = {};
        for (const route of document.routes)
          for (const [index, endpoint] of routeEndpoints(route).entries()) {
            if (
              endpoint.kind !== "terminal" ||
              endpoint.instanceId !== instance.id
            )
              continue;
            const drawn = symbol.pins.find(
              (item) => item.name === endpoint.pinName,
            )!;
            const geometry = resolveRouteGeometry(document, resolver, route)!;
            const end =
              index === 0
                ? geometry.centerline[0]!
                : geometry.centerline.at(-1)!;
            const { position } = instance.placement!;
            expect(end, endpoint.pinName).toEqual({
              x: position.x + drawn.at.x,
              y: position.y + drawn.at.y,
            });
            for (const segment of geometry.segments)
              expect(
                segment.from.x === segment.to.x ||
                  segment.from.y === segment.to.y,
              ).toBe(true);
            ends[endpoint.pinName] = [drawn.at.x, drawn.at.y];
          }
        return ends;
      };
      const nets = members();
      const spice = netlist("spice");
      const spectre = netlist("spectre");
      expect(spice).toMatch(/^X1 /mu);
      const box = wiresOnPins();
      expect(Object.keys(box).sort()).toEqual(
        ["INN", "INP", "OUT", "VB1", "VB2", "VDD"].sort(),
      );

      const report = await client.applyActions(
        [
          {
            kind: "set-cell-symbol-artwork",
            symbolMode: "custom",
            artworkText: JSON.stringify(OPAMP_TRIANGLE),
            pinMap: {
              INP: { pinName: "+" },
              INN: { pinName: "-" },
              OUT: { pinName: "OUT" },
              VDD: { pinName: "VDD" },
              VB1: { pinName: "VB1" },
              VB2: { pinName: "VB2" },
            },
          },
        ],
        { documentId: "opamp" },
      );
      expect(report.ok, report.message).toBe(true);
      expect(report.projectStructure?.changedDocumentIds).toContain("main");
      const triangle = controller.resolver.resolve(
        hierarchicalSymbolId("Opamp"),
      )!.definition;
      expect(triangle.primitives[0]).toMatchObject({ kind: "polygon" });
      expect(members()).toEqual(nets);
      expect(netlist("spice")).toBe(spice);
      expect(netlist("spectre")).toBe(spectre);
      expect(wiresOnPins()).toEqual({
        INN: [-60, -20],
        INP: [-60, 20],
        OUT: [60, 0],
        VDD: [-30, -50],
        VB1: [-10, -50],
        VB2: [10, -50],
      });

      // A Pin the artwork cannot draw is refused by name, changing nothing.
      const before = structuredClone(controller.project.documents);
      expect(
        await client.applyActions(
          [
            {
              kind: "set-cell-symbol-artwork",
              symbolMode: "custom",
              pinMap: { INP: { pinName: "+" } },
            },
          ],
          { documentId: "opamp" },
        ),
      ).toMatchObject({
        ok: false,
        actionKind: "set-cell-symbol-artwork",
        message: expect.stringContaining(
          "Opamp's custom symbol: Map Cell Pin INN to a graphical pin or an explicit supply",
        ),
      });
      expect(controller.project.documents).toEqual(before);

      await apply(
        [{ kind: "set-cell-symbol-artwork", symbolMode: "automatic" }],
        "opamp",
      );
      expect(members()).toEqual(nets);
      expect(netlist("spice")).toBe(spice);
      expect(wiresOnPins()).toEqual(box);
    },
  );

  it("allows set-display-alias on custom Cell artwork with labelVisibility hidden and separates it from the Cell name (#2429)", async () => {
    const { controller, apply } = await editor();
    await apply([{ kind: "create-cell", id: "opamp", name: "Opamp" }]);
    await apply(
      [
        {
          kind: "place-component",
          symbol: "port",
          id: "P_INP",
          reference: "INP",
          position: { x: 0, y: 0 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "P_INN",
          reference: "INN",
          position: { x: 0, y: 40 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "P_OUT",
          reference: "OUT",
          position: { x: 200, y: 20 },
        },
        {
          kind: "place-component",
          symbol: "vdd-port",
          id: "P_VDD",
          reference: "VDD",
          position: { x: 100, y: -40 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "P_VB1",
          reference: "VB1",
          position: { x: 80, y: 80 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "P_VB2",
          reference: "VB2",
          position: { x: 120, y: 80 },
        },
      ],
      "opamp",
    );
    await apply(
      [
        {
          kind: "set-cell-symbol-artwork",
          symbolMode: "custom",
          artworkText: JSON.stringify({
            ...OPAMP_TRIANGLE,
            labelVisibility: "hidden",
          }),
          pinMap: {
            INP: { pinName: "+" },
            INN: { pinName: "-" },
            OUT: { pinName: "OUT" },
            VDD: { pinName: "VDD" },
            VB1: { pinName: "VB1" },
            VB2: { pinName: "VB2" },
          },
        },
      ],
      "opamp",
    );
    await apply([
      {
        kind: "place-cell",
        childDocumentId: "opamp",
        instanceId: "X1",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
      },
    ]);

    // Aliasing X1 to A1 succeeds even with labelVisibility:"hidden", and
    // regroups the Cell name ("Opamp") out of the reference row so they never overlap.
    await apply([{ kind: "set-display-alias", instanceId: "X1", text: "A1" }]);
    const aliasLabel = controller.document.annotations.find(
      (annotation) =>
        annotation.kind === "instance-label" &&
        annotation.anchor.kind === "object" &&
        annotation.anchor.objectId === "X1",
    );
    const masterLabel = controller.document.annotations.find(
      (annotation) => annotation.id === "instance-master-X1",
    );
    expect(aliasLabel).toBeDefined();
    expect(flattenRichText(aliasLabel!.content!)).toBe("A1");
    expect(masterLabel).toBeDefined();
    expect(aliasLabel!.anchor.kind).toBe("object");
    expect(masterLabel!.anchor.kind).toBe("object");
    if (
      aliasLabel!.anchor.kind === "object" &&
      masterLabel!.anchor.kind === "object"
    ) {
      expect(aliasLabel!.anchor.localOffset.y).toBeGreaterThan(40);
      expect(masterLabel!.anchor.localOffset.y).toBeGreaterThan(
        aliasLabel!.anchor.localOffset.y,
      );
    }

    // showValue:false hides the Cell name while leaving the alias visible.
    await apply([
      {
        kind: "set-instance-display",
        instanceIds: ["X1"],
        showValue: false,
      },
    ]);
    expect(
      controller.document.annotations.find(
        (annotation) => annotation.id === "instance-master-X1",
      )?.visible,
    ).toBe(false);
    expect(
      controller.document.annotations.find(
        (annotation) => annotation.id === aliasLabel!.id,
      )?.visible,
    ).not.toBe(false);
  });

  it("binds a Cell Pin its artwork maps to a supply as a block's hidden VSS (#2842)", async () => {
    const { controller, client, apply } = await editor();
    const pin = (instance: string, name: string) => ({
      kind: "pin",
      instance: { kind: "instance", id: instance },
      pin: name,
    });
    // A substrate-tied resistor: a b gnd, drawn as a two-pin resistor.
    await apply([{ kind: "create-cell", id: "rx", name: "rx" }]);
    await apply(
      [
        {
          kind: "place-component",
          symbol: "resistor",
          id: "R1",
          reference: "R1",
          position: { x: 100, y: 100 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "Pa",
          reference: "a",
          position: { x: 0, y: 0 },
        },
        {
          kind: "place-component",
          symbol: "port",
          id: "Pb",
          reference: "b",
          position: { x: 0, y: 300 },
        },
        {
          kind: "place-component",
          symbol: "named-ground",
          id: "G",
          reference: "gnd",
          position: { x: 300, y: 300 },
        },
        { kind: "connect", from: pin("Pa", "P"), to: pin("R1", "1") },
        { kind: "connect", from: pin("Pb", "P"), to: pin("R1", "2") },
      ],
      "rx",
    );
    await apply(
      [
        {
          kind: "set-cell-symbol-artwork",
          symbolMode: "custom",
          artworkText: JSON.stringify({
            schemaVersion: 1,
            id: "rx-art",
            name: "rx",
            viewBox: { x: -40, y: -10, width: 80, height: 20 },
            pins: [
              pinAt("1", "passive", -40, 0, "west"),
              pinAt("2", "passive", 40, 0, "east"),
            ],
            primitives: [
              lead(-40, 0, -20, 0),
              {
                kind: "rectangle",
                bounds: { x: -20, y: -6, width: 40, height: 12 },
              },
              lead(20, 0, 40, 0),
            ],
            variants: [],
          }),
          pinMap: {
            a: { pinName: "1" },
            b: { pinName: "2" },
            gnd: { supply: "VSS" },
          },
        },
      ],
      "rx",
    );
    await apply([
      {
        kind: "place-cell",
        childDocumentId: "rx",
        instanceId: "X1",
        placement: { position: { x: 200, y: 0 }, rotation: 0, mirror: "none" },
      },
      {
        kind: "place-component",
        symbol: "port",
        id: "PIN",
        reference: "in",
        position: { x: 0, y: 0 },
      },
      {
        kind: "place-component",
        symbol: "port",
        id: "POUT",
        reference: "out",
        position: { x: 400, y: 0 },
      },
      { kind: "connect", from: pin("PIN", "P"), to: pin("X1", "a") },
      { kind: "connect", from: pin("X1", "b"), to: pin("POUT", "P") },
      {
        kind: "place-component",
        symbol: "resistor",
        id: "RL",
        reference: "RL",
        position: { x: 400, y: 100 },
      },
      {
        kind: "place-component",
        symbol: "ground",
        id: "GND",
        position: { x: 400, y: 200 },
      },
      { kind: "connect", from: pin("POUT", "P"), to: pin("RL", "1") },
      { kind: "connect", from: pin("RL", "2"), to: pin("GND", "0") },
    ]);
    const netlist = () => {
      const exported = createDesignNetlistExport(controller.project, {
        format: "spice",
      });
      expect(exported.status, JSON.stringify(exported)).toBe("ready");
      return exported.status === "ready" ? exported.file.text : "";
    };
    // Auto takes the one ground the parent draws, the node RL ends on (a
    // Cell printed as a subcircuit passes ground as its pin VSS).
    const auto = () => {
      const text = netlist();
      const ground = /^RL out (\S+) /mu.exec(text)?.[1];
      expect(ground).toBeDefined();
      expect(text).toContain(`\nX1 ${ground} in out rx\n`);
    };
    auto();
    await apply([
      {
        kind: "place-component",
        symbol: "named-ground",
        id: "AG",
        reference: "agnd",
        position: { x: 200, y: 200 },
      },
    ]);
    const ambiguous = () => {
      const result = createDesignNetlistExport(controller.project);
      expect(result.status).toBe("blocked");
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "MISSING_BLOCK_SUPPLY",
          message: expect.stringMatching(/X1\.gnd.*0, agnd/u),
        }),
      );
    };
    ambiguous();

    await apply([
      {
        kind: "set-terminal-net",
        target: { kind: "instance", id: "X1" },
        pin: "gnd",
        net: { kind: "net", name: "agnd" },
      },
    ]);
    expect(netlist()).toMatch(/^X1 agnd in out rx$/mu);

    // The block's VSS row chooses the same Net; null returns it to Auto.
    await apply([
      {
        kind: "set-block-supply",
        target: { kind: "instance", id: "X1" },
        supply: "VSS",
        net: null,
      },
    ]);
    ambiguous();
    await apply([
      {
        kind: "set-block-supply",
        target: { kind: "instance", id: "X1" },
        supply: "VSS",
        net: { kind: "net", name: "agnd" },
      },
    ]);
    expect(netlist()).toMatch(/^X1 agnd in out rx$/mu);
    expect(
      (
        await client.applyActions([
          {
            kind: "set-terminal-net",
            target: { kind: "instance", id: "X1" },
            pin: "a",
            net: { kind: "net", name: "agnd" },
          },
        ])
      ).message,
    ).toContain("X1.a is a pin of its symbol: wire it");

    // One remaining drawn return is unambiguous. With none, use conventional ground.
    await apply([
      {
        kind: "set-block-supply",
        target: { kind: "instance", id: "X1" },
        supply: "VSS",
        net: null,
      },
      { kind: "delete", target: { kind: "instance", id: "GND" } },
      { kind: "delete", target: { kind: "instance", id: "RL" } },
    ]);
    expect(netlist()).toMatch(/^X1 agnd in out rx$/mu);
    await apply([{ kind: "delete", target: { kind: "instance", id: "AG" } }]);
    expect(netlist()).toMatch(/^X1 VSS in out rx$/mu);
  });
});
