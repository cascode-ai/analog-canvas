import { beforeAll, expect, it } from "vitest";
import { createEmptyProject, type CircuitProject } from "@icm/model";
import {
  analyzeEdaSourceV3Cell,
  createDesignNetlistExport,
} from "@icm/netlist";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { importSpiceSources } from "@icm/spice";
import {
  builtInSymbols,
  createProjectSymbolResolver,
  drawnPinNames,
} from "@icm/symbols";
import { addOwnSubcircuit } from "../../../../packages/netlist/src/own-subcircuit.test-support";
import { hiddenTerminals } from "../features/properties/hidden-terminals";
import { liveAgentEditor } from "./live-agent-editor.test-support";

const pin = (id: string, name: string) => ({
  kind: "pin",
  instance: { kind: "instance", id },
  pin: name,
});
const wire = (id: string, name: string, portId: string) => ({
  kind: "connect",
  from: pin(id, name),
  to: pin(portId, "P"),
});
const place = (
  id: string,
  symbol: string,
  reference: string,
  x: number,
  y: number,
) => ({
  kind: "place-component",
  id,
  symbol,
  reference,
  position: { x, y },
});

async function openEditor(project?: CircuitProject) {
  const editor = liveAgentEditor(
    project ? { project: structuredClone(project) } : {},
  );
  await editor.client.connect("session-1.code");
  const apply = async (actions: unknown[], documentId = "main") => {
    const result = await editor.client.applyActions(actions, { documentId });
    expect(result.ok, result.message).toBe(true);
  };
  return { ...editor, apply };
}

let drawn: CircuitProject;
beforeAll(async () => {
  const { controller, apply } = await openEditor();
  await apply([{ kind: "create-cell", id: "inv", name: "inv" }]);
  await apply(
    [
      place("vin", "port", "in", 0, 200),
      place("vout", "port", "out", 400, 200),
      place("vp", "vdd-port", "vdd", 200, 0),
      place("vn", "named-ground", "gnd", 200, 400),
      place("mp", "pmos", "MP", 200, 100),
      place("mn", "nmos", "MN", 200, 300),
      { kind: "set-model", instanceId: "mn", model: "nmos" },
      { kind: "set-model", instanceId: "mp", model: "pmos" },
      wire("mn", "G", "vin"),
      wire("mp", "G", "vin"),
      wire("mn", "D", "vout"),
      wire("mp", "D", "vout"),
      wire("mn", "S", "vn"),
      wire("mp", "S", "vp"),
      {
        kind: "set-terminal-net",
        target: { kind: "instance", id: "mn" },
        pin: "B",
        net: { kind: "net", name: "gnd" },
      },
      {
        kind: "set-terminal-net",
        target: { kind: "instance", id: "mp" },
        pin: "B",
        net: { kind: "net", name: "vdd" },
      },
      { kind: "set-cell-pin-order", pins: ["in", "out", "vdd", "gnd"] },
    ],
    "inv",
  );
  await apply([
    place("pa", "port", "a", 0, 100),
    place("pb", "port", "b", 500, 100),
    place("pc", "port", "c", 1000, 100),
    place("av", "vdd-port", "AVDD", 200, 0),
    place("dv", "vdd-port", "DVDD", 700, 0),
    place("ret", "named-ground", "VRET", 500, 400),
    ...["X1", "X2"].map((reference, i) => ({
      kind: "place-cell",
      instanceId: reference,
      reference,
      childDocumentId: "inv",
      placement: {
        position: { x: 200 + i * 500, y: 200 },
        rotation: 0,
        mirror: "none",
      },
    })),
    wire("X1", "in", "pa"),
    wire("X1", "out", "pb"),
    wire("X2", "in", "pb"),
    wire("X2", "out", "pc"),
    wire("X1", "vdd", "av"),
    wire("X2", "vdd", "dv"),
    wire("X1", "gnd", "ret"),
    wire("X2", "gnd", "ret"),
  ]);
  drawn = parseProject(serializeProject(controller.project));
}, 30_000);

function checkInverterCalls(project: CircuitProject) {
  for (const [format, lines] of [
    [
      "spice",
      [
        ".subckt inv in out vdd gnd",
        "X1 a b AVDD VRET inv",
        "X2 b c DVDD VRET inv",
      ],
    ],
    [
      "spectre",
      [
        "subckt inv (in out vdd gnd)",
        "X1 (a b AVDD VRET) inv",
        "X2 (b c DVDD VRET) inv",
      ],
    ],
  ] as const) {
    const result = createDesignNetlistExport(project, { format });
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
    if (result.status === "ready")
      for (const line of lines)
        expect(result.file.text.split("\n"), result.file.text).toContain(line);
  }
}

it("reopens two drawn callers with the declared positional interface in both dialects", async () => {
  checkInverterCalls(drawn);
});

it("hides a supply on a schema 91 captured block without replacing its saved artwork or either caller's Nets", async () => {
  const file = JSON.parse(serializeProject(drawn));
  file.schemaVersion = 91;
  for (const doc of file.documents)
    if (doc.netlist) delete doc.netlist.pinOrder;
  const symbolId = drawn.documents[0]!.instances.find(
    (i) => i.id === "X2",
  )!.symbolId;
  const index = drawn.componentDefinitions!.findIndex(
    (item) => item.symbol.id === symbolId,
  );
  const symbol = file.componentDefinitions[index].symbol;
  symbol.variants = [];
  for (const primitive of symbol.primitives)
    if (primitive.part === "supply-lead") delete primitive.part;
  const mark = {
    kind: "circle",
    center: { x: 0, y: 0 },
    radius: 3,
    fill: "none",
  } as const;
  symbol.primitives.push({ ...mark, center: [0, 0] });
  const project = parseProject(JSON.stringify(file));
  const { controller, apply } = await openEditor(project);
  await apply([
    {
      kind: "set-instance-display",
      instanceIds: ["X2"],
      showSupplyPins: false,
    },
  ]);
  const reopened = parseProject(serializeProject(controller.project));
  const resolver = createProjectSymbolResolver(reopened, builtInSymbols);
  const caller = reopened.documents[0]!.instances.find((i) => i.id === "X2")!;
  const hidden = resolver.resolve(caller.symbolId, caller.symbolVariantId)!;
  expect(hidden.definition.primitives).toContainEqual(
    expect.objectContaining(mark),
  );
  expect(drawnPinNames(hidden).sort()).toEqual(["in", "out"]);
  for (const format of ["spice", "spectre"] as const) {
    const before = createDesignNetlistExport(project, { format });
    const after = createDesignNetlistExport(reopened, { format });
    expect(before.status).toBe("ready");
    expect(after.status).toBe("ready");
    if (before.status === "ready" && after.status === "ready")
      expect(after.file.text).toBe(before.file.text);
  }
});

it("binds a four-terminal external winding on three leads and retains the explicit substrate after an appearance edit", async () => {
  const { controller, apply } = await openEditor();
  await apply([
    {
      kind: "apply-component-definition",
      edit: {
        kind: "apply_model_source",
        source: {
          id: "coil-source",
          language: "spice",
          entry: "coil.spi",
          revision: 0,
          files: [
            {
              path: "coil.spi",
              text: ".subckt ind_sym_4n5 a b ct sub\nL1 a ct 2n\nL2 b ct 2n\nRsub ct sub 1meg\n.ends ind_sym_4n5\n",
            },
          ],
        },
        definitions: [{ definitionId: "coil", entry: "ind_sym_4n5" }],
      },
    },
  ]);
  await apply([
    place("coil1", "center-tap-inductor", "L1", 200, 200),
    { kind: "set-model", instanceId: "coil1", model: "ind_sym_4n5" },
    place("pa", "port", "P", 0, 200),
    place("pb", "port", "N", 400, 200),
    place("ct", "port", "TAP", 200, 0),
    place("ps", "port", "VSUB", 450, 400),
    wire("coil1", "1", "pa"),
    wire("coil1", "2", "pb"),
    wire("coil1", "3", "ct"),
    {
      kind: "set-terminal-net",
      target: { kind: "instance", id: "coil1" },
      pin: "sub",
      net: { kind: "net", name: "VSUB" },
    },
  ]);
  for (const showReference of [true, false]) {
    await apply([
      { kind: "set-instance-display", instanceIds: ["coil1"], showReference },
    ]);
    const project = parseProject(serializeProject(controller.project));
    const resolver = createProjectSymbolResolver(project, builtInSymbols);
    const coil = project.documents[0]!.instances.find(
      (instance) => instance.id === "coil1",
    )!;
    expect(
      new Set(
        drawnPinNames(resolver.resolve(coil.symbolId, coil.symbolVariantId)!),
      ),
    ).toEqual(new Set(["1", "2", "3"]));
    expect(hiddenTerminals(project, coil, resolver)).toContainEqual(
      expect.objectContaining({ formalName: "sub" }),
    );
    for (const [format, call] of [
      ["spice", "XL1 P N TAP VSUB ind_sym_4n5"],
      ["spectre", "XL1 (P N TAP VSUB) ind_sym_4n5"],
    ] as const) {
      const result = createDesignNetlistExport(project, { format });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
      if (result.status === "ready")
        expect(result.file.text.split("\n")).toContain(call);
    }
  }
});

it("changes the hidden signal of a fully mapped Cell variant through its formal name", async () => {
  const { controller, apply } = await openEditor();
  const names = ["a", "b", "ct", "sub"];
  await apply([{ kind: "create-cell", id: "coil", name: "coil" }]);
  await apply(
    [
      ...names.map((name, i) => place("pin-" + name, "port", name, i * 100, 0)),
      { kind: "set-cell-pin-order", pins: names },
    ],
    "coil",
  );
  const symbol = structuredClone(
    builtInSymbols.find(({ id }) => id === "tcoil")!,
  );
  symbol.pins.push({ ...symbol.pins[0]!, name: "BODY", at: { x: 0, y: 50 } });
  symbol.variants = [{ id: "three-lead", hiddenPinNames: ["BODY"] }];
  await apply(
    [
      {
        kind: "set-cell-symbol-artwork",
        symbolMode: "custom",
        artworkText: JSON.stringify(symbol),
        pinMap: Object.fromEntries(
          names.map((name, i) => [
            name,
            { pinName: ["1", "2", "3", "BODY"][i] },
          ]),
        ),
      },
    ],
    "coil",
  );
  await apply([
    ...["A", "B", "CT", "VSUB"].map((name, i) =>
      place("parent-" + name, "port", name, i * 200, 0),
    ),
    {
      kind: "place-cell",
      instanceId: "XC",
      reference: "XC",
      childDocumentId: "coil",
      placement: { position: { x: 250, y: 200 }, rotation: 0, mirror: "none" },
    },
    ...names
      .slice(0, 3)
      .map((name) => wire("XC", name, "parent-" + name.toUpperCase())),
  ]);
  const project = structuredClone(controller.project);
  project.documents[0]!.instances.find(
    ({ id }) => id === "XC",
  )!.symbolVariantId = "three-lead";
  const editor = await openEditor(parseProject(serializeProject(project)));
  for (const format of ["spice", "spectre"] as const) {
    const missing = createDesignNetlistExport(editor.controller.project, {
      format,
    });
    expect(missing.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MISSING_PIN_NET",
        message: expect.stringMatching(/XC\.sub.*Properties/u),
        primary: expect.objectContaining({
          kind: "terminal",
          endpoint: { kind: "terminal", instanceId: "XC", pinName: "sub" },
        }),
      }),
    );
  }
  await editor.apply([
    {
      kind: "set-terminal-net",
      target: { kind: "instance", id: "XC" },
      pin: "sub",
      net: { kind: "net", name: "VSUB" },
    },
  ]);
  await editor.apply([
    { kind: "set-instance-display", instanceIds: ["XC"], showReference: false },
  ]);
  const saved = parseProject(serializeProject(editor.controller.project));
  for (const [format, card] of [
    ["spice", "XC A B CT VSUB coil"],
    ["spectre", "XC (A B CT VSUB) coil"],
  ] as const) {
    const result = createDesignNetlistExport(saved, { format });
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
    if (result.status === "ready")
      expect(result.file.text.split("\n")).toContain(card);
  }
});

it("keeps both caller domains when the inverter switches to two-pin artwork and repairs Auto by formal pin", async () => {
  const { controller, apply, client } = await openEditor(drawn);
  await apply([
    {
      kind: "set-instance-display",
      instanceIds: ["X2"],
      showSupplyPins: false,
    },
  ]);
  const artwork = {
    schemaVersion: 1,
    id: "two-pin-inv",
    name: "Inverter",
    viewBox: { x: -40, y: -20, width: 80, height: 40 },
    pins: [
      {
        name: "A",
        role: "input",
        at: { x: -40, y: 0 },
        direction: "west",
        presentation: { visibility: "visible" },
      },
      {
        name: "Y",
        role: "output",
        at: { x: 40, y: 0 },
        direction: "east",
        presentation: { visibility: "visible" },
      },
    ],
    primitives: [
      {
        kind: "polygon",
        points: [
          { x: -40, y: -20 },
          { x: 40, y: 0 },
          { x: -40, y: 20 },
        ],
        fill: "none",
      },
    ],
    variants: [],
  };
  await apply(
    [
      {
        kind: "set-cell-symbol-artwork",
        symbolMode: "custom",
        artworkText: JSON.stringify(artwork),
        pinMap: {
          in: { pinName: "A" },
          out: { pinName: "Y" },
          vdd: { supply: "VDD" },
          gnd: { supply: "VSS" },
        },
      },
    ],
    "inv",
  );
  checkInverterCalls(parseProject(serializeProject(controller.project)));
  const bind = (name: string | null) => ({
    kind: "set-terminal-net",
    target: { kind: "instance", id: "X2" },
    pin: "vdd",
    net: name ? { kind: "net", name } : null,
  });
  await apply([bind(null)]);
  const blocked = createDesignNetlistExport(controller.project);
  expect(blocked.status).toBe("blocked");
  const ambiguity = blocked.diagnostics.find(
    (item) => item.code === "MISSING_BLOCK_SUPPLY",
  );
  expect(ambiguity?.objectIds).toContain("X2");
  expect(ambiguity?.primary.endpoint).toEqual({
    kind: "terminal",
    instanceId: "X2",
    pinName: "vdd",
  });
  for (const token of ["X2", "vdd", "AVDD", "DVDD"])
    expect(ambiguity?.message).toContain(token);
  const findings = () =>
    client
      .documentState("main", { refresh: true, diagnostics: "items" })
      .then((state) => state.diagnostics ?? []);
  expect(await findings()).toContainEqual(
    expect.objectContaining({ code: "MISSING_BLOCK_SUPPLY" }),
  );
  await apply([bind("DVDD")]);
  expect(await findings()).not.toContainEqual(
    expect.objectContaining({ code: "MISSING_BLOCK_SUPPLY" }),
  );
  checkInverterCalls(parseProject(serializeProject(controller.project)));
});

it("imports and reopens the same two power-domain calls in both dialects", async () => {
  const path = "two-domains.sp";
  const text = [
    ".subckt inv in out vdd gnd",
    "MP out in vdd vdd pmos w=2u l=1u",
    "MN out in gnd gnd nmos w=1u l=1u",
    ".ends inv",
    ".subckt parent a b c AVDD DVDD VRET",
    "X1 a b AVDD VRET inv",
    "X2 b c DVDD VRET inv",
    ".ends parent",
    ".end",
  ].join("\n");
  const result = await importSpiceSources(
    [{ path, bytes: new TextEncoder().encode(text) }],
    path,
  );
  expect(result.project, JSON.stringify(result.diagnostics)).toBeTruthy();
  checkInverterCalls(parseProject(serializeProject(result.project!)));
});

it("hides and restores a generated inverter's supply leads without changing either instance", async () => {
  const { controller, apply } = await openEditor(drawn);
  for (const showSupplyPins of [false, true]) {
    await apply([
      {
        kind: "set-instance-display",
        instanceIds: ["X1", "X2"],
        showSupplyPins,
      },
    ]);
    const reopened = parseProject(serializeProject(controller.project));
    const resolver = createProjectSymbolResolver(reopened, builtInSymbols);
    for (const caller of reopened.documents
      .find((cell) => cell.id === "main")!
      .instances.filter((instance) => ["X1", "X2"].includes(instance.id))) {
      const pins = drawnPinNames(
        resolver.resolve(caller.symbolId, caller.symbolVariantId)!,
      );
      expect(new Set(pins)).toEqual(
        new Set(showSupplyPins ? ["in", "out", "vdd", "gnd"] : ["in", "out"]),
      );
      expect(
        hiddenTerminals(reopened, caller, resolver)
          .map((pin) => pin.pinName)
          .sort(),
      ).toEqual(showSupplyPins ? [] : ["gnd", "vdd"]);
    }
    checkInverterCalls(reopened);
  }
});

it("can keep a named rail internal, expose an existing Net by name, and declare an unused formal", async () => {
  const { controller, apply } = await openEditor(drawn);
  await apply(
    [
      {
        kind: "add-power-rail",
        name: "BIAS",
        start: { x: 600, y: 300 },
        end: { x: 800, y: 300 },
      },
    ],
    "inv",
  );
  const inv = () =>
    controller.project.documents.find((doc) => doc.id === "inv")!;
  const rail = inv().routes.find(
    (route) => route.presentation === "power-rail",
  )!;
  await apply(
    [{ kind: "set-vdd-mode", instanceId: rail.id, mode: "internal" }],
    "inv",
  );
  expect(
    inv().netlist?.terminals.some((terminal) => terminal.name === "BIAS"),
  ).toBe(false);
  expect(inv().connectivityEvidence).toContainEqual(
    expect.objectContaining({
      kind: "name-claim",
      netId: rail.netId,
      name: "BIAS",
      scope: "local",
    }),
  );
  await apply(
    [
      { kind: "add-cell-terminal", net: "BIAS" },
      { kind: "add-cell-terminal", net: "spare" },
    ],
    "inv",
  );
  const stored = parseProject(serializeProject(controller.project));
  const child = stored.documents.find((cell) => cell.id === "inv")!;
  expect(
    child.netlist?.terminals.find((terminal) => terminal.name === "BIAS")
      ?.netId,
  ).toBe(rail.netId);
  const spare = child.netlist!.terminals.find(
    (terminal) => terminal.name === "spare",
  )!;
  const owner = child.instances.find((instance) =>
    spare.interfaceInstanceIds.includes(instance.id),
  );
  expect(owner).toMatchObject({ symbolId: "port", placement: null });
  expect(child.nets.find((net) => net.id === spare.netId)?.terminals).toEqual([
    { instanceId: owner!.id, pinName: "P" },
  ]);
  await apply([
    wire("X1", "BIAS", "pa"),
    wire("X2", "BIAS", "pb"),
    wire("X1", "spare", "pc"),
    wire("X2", "spare", "pc"),
  ]);
  for (const [format, expected] of [
    [
      "spice",
      [
        ".subckt inv in out vdd gnd BIAS spare",
        "X1 a b AVDD VRET a c inv",
        "X2 b c DVDD VRET b c inv",
      ],
    ],
    [
      "spectre",
      [
        "subckt inv (in out vdd gnd BIAS spare)",
        "X1 (a b AVDD VRET a c) inv",
        "X2 (b c DVDD VRET b c) inv",
      ],
    ],
  ] as const) {
    const result = createDesignNetlistExport(
      parseProject(serializeProject(controller.project)),
      { format },
    );
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
    if (result.status === "ready")
      for (const line of expected)
        expect(result.file.text.split("\n")).toContain(line);
  }
});

it("keeps distinct native Spectre terminal identities when a mapped variant hides one", async () => {
  const project = createEmptyProject("case-sensitive", "dut", "parent");
  const parent = project.documents[0]!;
  addOwnSubcircuit(project, "sense", ["P", "p"]);
  const source = project.modelSources![0]!;
  source.language = "spectre";
  source.entry = "sense.scs";
  source.files = [
    {
      path: "sense.scs",
      text: "subckt sense (P p)\nR1 (P p) resistor r=1k\nends sense\n",
    },
  ];
  const definition = project.externalSubcircuitDefinitions[0]!;
  const graphicPins = ["HIGH", "LOW"];
  project.componentDefinitions = [
    {
      symbol: {
        id: "sense-symbol",
        name: "Sense",
        schemaVersion: 1,
        viewBox: { x: -10, y: -10, width: 20, height: 20 },
        pins: graphicPins.map((name, i) => ({
          name,
          role: "passive",
          at: { x: 10 * i, y: 0 },
          direction: "west",
          presentation: { visibility: "visible" },
        })),
        primitives: [],
        variants: [{ id: "one-pin", hiddenPinNames: ["LOW"] }],
      },
      circuitBinding: {
        definitionId: definition.id,
        terminals: definition.terminals.map((terminal, i) => ({
          terminalId: terminal.id,
          pinName: graphicPins[i]!,
        })),
      },
    },
  ];
  parent.instances.push({
    id: "x",
    reference: "X1",
    symbolId: "sense-symbol",
    symbolVariantId: "one-pin",
    placement: { position: { x: 200, y: 200 }, rotation: 0, mirror: "none" },
    netlist: {
      binding: { kind: "external-subcircuit", definitionId: definition.id },
      parameters: {},
    },
  });
  const editor = await openEditor(project);
  await editor.apply(
    [
      place("hi", "port", "HI", 0, 0),
      place("lo", "port", "LO", 100, 0),
      wire("x", "P", "hi"),
    ],
    parent.id,
  );
  const setNet = (pin: string) => ({
    kind: "set-terminal-net",
    target: { kind: "instance", id: "x" },
    pin,
    net: { kind: "net", name: "LO" },
  });
  const rejected = await editor.client.applyActions([setNet("P")], {
    documentId: parent.id,
  });
  expect(rejected.ok).toBe(false);
  expect(rejected.message).toContain("wire it");
  expect(
    createDesignNetlistExport(editor.controller.project, { format: "spectre" })
      .diagnostics,
  ).toContainEqual(
    expect.objectContaining({
      code: "MISSING_PIN_NET",
      message: expect.stringMatching(/X1\.p.*Properties/u),
      primary: expect.objectContaining({
        kind: "terminal",
        endpoint: { kind: "terminal", instanceId: "x", pinName: "p" },
      }),
    }),
  );
  await editor.apply([setNet("p")], parent.id);
  const cell = analyzeEdaSourceV3Cell(
    editor.controller.project,
    parent.id,
  ).ir!.cells.find((cell) => cell.id === parent.id)!;
  expect(
    cell.instances
      .find((instance) => instance.id === "x")!
      .nodes.map((node) => [node.netName, node.sourceTerminal?.id]),
  ).toEqual([
    ["HI", "own-sense-P"],
    ["LO", "own-sense-p"],
  ]);
});
