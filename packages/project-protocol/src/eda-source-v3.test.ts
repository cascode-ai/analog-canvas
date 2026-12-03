import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createEmptyProject,
  createRoutePath,
  type RouteEndpoint,
} from "@icm/model";
import { createDesignNetlistExport } from "@icm/netlist";
import { externalSubcircuitSymbolId } from "@icm/symbols";
import { parseProject, serializeProject } from "./index.js";
import { createEdaSourceExport } from "./eda-source.js";
import { createEdaSourceV3Export } from "./eda-source-v3.js";

const goldenDirectory = new URL(
  "../../../fixtures/eda-source/",
  import.meta.url,
);
const read = (name: string) =>
  readFileSync(new URL(name, goldenDirectory), "utf8");

function nativeMosProject(
  parameters: Record<string, string>,
  symbolId = "nmos",
) {
  const project = createEmptyProject("native-mos", "Native MOS", "main");
  const cell = project.documents[0]!;
  cell.instances.push({
    id: "transistor",
    reference: "M1",
    symbolId,
    placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    netlist: {
      binding: { kind: "model", deviceClass: "mos", name: "native_model" },
      parameters,
    },
  });
  for (const pins of [["D"], ["G"], ["S", "B"]])
    cell.nets.push({
      id: "net-" + pins[0],
      terminals: pins.map((pinName) => ({ instanceId: "transistor", pinName })),
    });
  return project;
}

describe("EDA Source v3", () => {
  it("exports only explicitly set MOS values while the design netlist uses placement defaults", () => {
    const project = nativeMosProject({ w: "1u", l: "150n", NF: "1", m: "1" });
    project.documents[0]!.instances[0]!.netlist!.placementDefaults = [
      "l",
      "nf",
    ];
    for (const exportSource of [
      createEdaSourceExport,
      createEdaSourceV3Export,
    ]) {
      const eda = exportSource(project, "main");
      if (eda.status !== "ready")
        throw new Error(JSON.stringify(eda.diagnostics));
      expect(eda.source.circuits[0]!.instances[0]!.sourceParameters).toEqual({
        w: "1u",
        m: "1",
      });
    }
    const netlist = createDesignNetlistExport(project, { format: "spectre" });
    expect(netlist).toMatchObject({ status: "ready" });
    if (netlist.status !== "ready") return;
    expect(netlist.file.text).toMatch(/\bl=150n\b/u);
    expect(netlist.file.text).toMatch(/\bnf=1\b/iu);
  });

  it("leaves missing MOS geometry to the target model and keeps the Spectre requirement", () => {
    const project = nativeMosProject({ w: "2u", m: "1" });
    const snapshot = parseProject(serializeProject(project));
    const v3 = createEdaSourceV3Export(snapshot, "main");
    if (v3.status !== "ready") throw new Error(JSON.stringify(v3.diagnostics));
    expect(v3.source.circuits[0]!.instances[0]!.sourceParameters).toEqual({
      w: "2u",
      m: "1",
    });
    expect(createEdaSourceExport(snapshot, "main")).toMatchObject({
      status: "blocked",
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "EDA_SOURCE_NETLIST_ERROR",
          message: expect.stringContaining("requires parameter l"),
        }),
      ]),
    });
    const spectreOptions = {
      format: "spectre" as const,
      allowModelDefaultMosGeometry: true,
    };
    expect(createDesignNetlistExport(snapshot, spectreOptions)).toMatchObject({
      status: "blocked",
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "MISSING_REQUIRED_PARAMETER",
          parameter: "l",
        }),
      ]),
    });
  });

  it("exports an SG13G2 MOS with Canvas terminal roles and no automatic overrides", () => {
    const parameters = { w: "150n", l: "130n", ng: "1", m: "1" };
    const project = nativeMosProject(parameters);
    const netlist = project.documents[0]!.instances[0]!.netlist!;
    netlist.binding = { kind: "external-subcircuit", definitionId: "sg13" };
    netlist.placementDefaults = ["w", "l", "ng", "m"];
    project.externalSubcircuitDefinitions.push({
      id: "sg13",
      name: "sg13_lv_nmos",
      interfaceStatus: "declared",
      terminals: ["d", "g", "s", "b"].map((name) => ({
        id: name,
        name,
        direction: "passive",
      })),
      formalParameters: Object.keys(parameters).map((name) => ({ name })),
    });
    for (const exportSource of [
      createEdaSourceExport,
      createEdaSourceV3Export,
    ]) {
      const result = exportSource(project, "main");
      if (result.status !== "ready")
        throw new Error(JSON.stringify(result.diagnostics));
      const [instance] = result.source.circuits[0]!.instances;
      expect(instance?.sourceParameters).toEqual({});
      expect(instance?.nodes.map((node) => node.pinName)).toEqual([
        "D",
        "G",
        "S",
        "B",
      ]);
    }
  });

  it("lets a declared-only MOS use a native default for its required source width", () => {
    const project = nativeMosProject({ w: "1u", m: "1" });
    const netlist = project.documents[0]!.instances[0]!.netlist!;
    netlist.binding = {
      kind: "external-subcircuit",
      definitionId: "external-mos",
    };
    netlist.placementDefaults = ["w"];
    project.externalSubcircuitDefinitions.push({
      id: "external-mos",
      name: "external_mos",
      interfaceStatus: "declared",
      terminals: ["D", "G", "S", "B"].map((pin) => ({
        id: pin,
        name: pin,
        direction: "passive",
      })),
      formalParameters: [{ name: "w" }, { name: "m", defaultValue: "1" }],
    });
    const result = createEdaSourceV3Export(project, "main");
    if (result.status !== "ready")
      throw new Error(JSON.stringify(result.diagnostics));
    expect(result.source.circuits[0]!.instances[0]!.sourceParameters).toEqual({
      m: "1",
    });
  });

  it("preserves non-MOS parameters through EDA Source", () => {
    const project = createEmptyProject("passive", "Passive", "main");
    const document = project.documents[0]!;
    document.instances.push({
      id: "resistor",
      reference: "R1",
      symbolId: "resistor",
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
      netlist: {
        parameters: { value: "2k", m: "2" },
        placementDefaults: ["m"],
      },
    });
    for (const pinName of ["1", "2"])
      document.nets.push({
        id: `n-${pinName}`,
        terminals: [{ instanceId: "resistor", pinName }],
      });
    const result = createEdaSourceV3Export(project, "main");
    if (result.status !== "ready")
      throw new Error(JSON.stringify(result.diagnostics));
    expect(result.source.circuits[0]!.instances[0]!.sourceParameters).toEqual({
      m: "2",
      value: "2k",
    });
  });

  it("leaves reviewed fixed MOS dimensions to the master", () => {
    const project = nativeMosProject({ m: "1" }, "ndmos");
    const instance = project.documents[0]!.instances[0]!;
    instance.netlist!.binding = {
      kind: "external-subcircuit",
      definitionId: "fixed",
    };
    project.externalSubcircuitDefinitions.push({
      id: "fixed",
      name: "sky130_fd_pr__nfet_20v0",
      interfaceStatus: "declared",
      terminals: ["D", "G", "S", "B"].map((pin) => ({
        id: pin,
        name: pin,
        direction: "passive",
      })),
      formalParameters: [{ name: "m", defaultValue: "1" }],
    });
    const snapshot = parseProject(serializeProject(project));
    const v3 = createEdaSourceV3Export(snapshot, "main");
    if (v3.status !== "ready") throw new Error(JSON.stringify(v3.diagnostics));
    expect(v3.source.circuits[0]!.instances[0]!.sourceParameters).toEqual({
      m: "1",
    });
    expect(createEdaSourceExport(snapshot, "main")).toMatchObject({
      status: "ready",
      source: {
        circuits: [
          {
            instances: [
              { sourceParameters: { w: "29.41", l: "2.95", m: "1" } },
            ],
          },
        ],
      },
    });
    project.externalSubcircuitDefinitions[0]!.formalParameters = [
      { name: "m" },
    ];
    instance.netlist!.placementDefaults = ["m"];
    const inherited = createEdaSourceV3Export(project, "main");
    if (inherited.status !== "ready")
      throw new Error(JSON.stringify(inherited.diagnostics));
    expect(
      inherited.source.circuits[0]!.instances[0]!.sourceParameters,
    ).toEqual({});
    delete instance.netlist!.placementDefaults;
    instance.netlist!.parameters.W = "5u";
    const conflicting = createEdaSourceV3Export(
      parseProject(serializeProject(project)),
      "main",
    );
    expect(conflicting).toMatchObject({
      status: "blocked",
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringContaining("FIXED_MOS_GEOMETRY_OVERRIDE"),
        }),
      ]),
    });
  });

  it("joins reversed parent and child buses by ordered member identity", () => {
    const project = parseProject(read("eda-source-v3-golden.icproj.json"));
    const parent = createEdaSourceV3Export(project, "parent");
    const child = createEdaSourceV3Export(project, "child");
    if (parent.status !== "ready" || child.status !== "ready")
      throw new Error(JSON.stringify({ parent, child }));

    const [caller] = parent.source.circuits;
    const [definition] = child.source.circuits;
    expect(caller!.ports[0]!.members.map((member) => member.id)).toEqual([
      "parent-bit-1",
      "parent-bit-0",
    ]);
    expect(definition!.ports[0]!.members.map((member) => member.id)).toEqual([
      "child-bit-0",
      "child-bit-1",
    ]);
    const [call] = caller!.instances;
    expect(call!.sourceSubcircuit).toEqual({
      kind: "cell",
      documentId: "child",
      name: "vector_child",
    });
    expect(
      call!.nodes.map((node) => [node.netId, node.terminal?.memberId]),
    ).toEqual([
      ["parent-net-1", "child-bit-0"],
      ["parent-net-0", "child-bit-1"],
    ]);
  });

  it("retains a whole-bus wire, its scalar tap, a same-bit branch, and a source alias", () => {
    const project = structuredClone(
      parseProject(read("eda-source-v3-golden.icproj.json")),
    );
    const parent = project.documents.find((item) => item.id === "parent")!;
    const start = {
      kind: "terminal",
      instanceId: "parent-port-marker",
      pinName: "P",
    } as const;
    const end = {
      kind: "terminal",
      instanceId: "child-call",
      pinName: "B<0:1>",
    } as const;
    const junction = { kind: "junction", junctionId: "bus-junction" } as const;
    const parentBitIds = ["parent-bit-1", "parent-bit-0"];
    const childBitIds = ["child-bit-0", "child-bit-1"];
    const junctionBitIds = ["junction-bit-1", "junction-bit-0"];
    const netIds = ["parent-net-1", "parent-net-0"];
    parent.junctions.push({
      id: junction.junctionId,
      netId: netIds[0]!,
      position: { x: 140, y: 0 },
      members: junctionBitIds.map((id, i) => ({ id, netId: netIds[i]! })),
    });
    const whole = (
      id: string,
      from: RouteEndpoint,
      to: RouteEndpoint,
      starts: string[],
      ends: string[],
    ) =>
      createRoutePath({
        id,
        netId: netIds[0]!,
        start: from,
        end: to,
        bends: [],
        modes: ["manual"],
        members: netIds.map((netId, i) => ({
          id: id + "-" + i,
          netId,
          startMemberId: starts[i]!,
          endMemberId: ends[i]!,
        })),
      });
    parent.routes.push(
      whole("bus-entry", start, junction, parentBitIds, junctionBitIds),
      whole("bus-call", junction, end, junctionBitIds, childBitIds),
    );
    parent.junctions.push(
      { id: "tap", netId: netIds[0]!, position: { x: 140, y: 70 } },
      { id: "branch", netId: netIds[0]!, position: { x: 0, y: 70 } },
    );
    parent.routes.push(
      createRoutePath({
        id: "tap-route",
        netId: netIds[0]!,
        start: { ...junction, memberId: junctionBitIds[0]! },
        end: { kind: "junction", junctionId: "tap" },
        bends: [],
        modes: ["manual"],
      }),
      createRoutePath({
        id: "branch-route",
        netId: netIds[0]!,
        start: { ...start, memberId: parentBitIds[0]! },
        end: { kind: "junction", junctionId: "branch" },
        bends: [],
        modes: ["manual"],
      }),
    );
    parent.connectivityEvidence.push({
      kind: "net-name-hint",
      id: "alias-evidence",
      origin: "legacy-explicit-net-property",
      netId: netIds[0]!,
      sourceName: "FIRST_BIT_ALIAS",
    });

    const result = createEdaSourceV3Export(
      parseProject(serializeProject(project)),
      "parent",
    );
    if (result.status !== "ready")
      throw new Error(JSON.stringify(result.diagnostics));
    const [cell] = result.source.circuits;
    expect(
      cell!.sourceGeometry.routes.find(({ id }) => id === "bus-call"),
    ).toMatchObject({
      members: [
        {
          id: "bus-call-0",
          netId: "parent-net-1",
          startMemberId: "junction-bit-1",
          endMemberId: "child-bit-0",
        },
        {
          id: "bus-call-1",
          netId: "parent-net-0",
          startMemberId: "junction-bit-0",
          endMemberId: "child-bit-1",
        },
      ],
    });
    expect(
      cell!.sourceGeometry.routes.find(({ id }) => id === "tap-route"),
    ).toMatchObject({
      netId: "parent-net-1",
      start: { kind: "junction", memberId: "junction-bit-1" },
    });
    expect(
      cell!.sourceGeometry.routes.find(({ id }) => id === "branch-route"),
    ).toMatchObject({
      netId: "parent-net-1",
      start: { kind: "port", memberId: "parent-bit-1" },
    });
    expect(
      cell!.nets.find(({ id }) => id === "parent-net-1")!.aliases,
    ).toContainEqual({
      name: "FIRST_BIT_ALIAS",
      scope: "local",
    });
    expect(cell!.nets.find(({ id }) => id === "parent-net-0")!.aliases).toEqual(
      [],
    );
  });

  it.each([true, false])(
    "preserves instance order and validates placement with collapsed=%s",
    (collapsed) => {
      const project = createEmptyProject("arrays", "Arrays", "arrays");
      const [document] = project.documents;
      document!.instanceGroups = [
        {
          id: "forward",
          referencePrefix: "RF",
          memberIds: ["up-0", "up-1"],
          collapsed,
        },
        {
          id: "reverse",
          referencePrefix: "RR",
          memberIds: ["down-1", "down-0"],
          collapsed,
        },
      ];
      const placements = [
        ["up-0", "RF0", 0],
        ["up-1", "RF1", null],
        ["down-1", "RR1", 300],
        ["down-0", "RR0", null],
      ] as const;
      for (const [id, reference, x] of placements) {
        document!.instances.push({
          id,
          reference,
          symbolId: "resistor",
          placement:
            x === null
              ? null
              : { position: { x, y: 0 }, rotation: 0, mirror: "none" },
          netlist: {
            binding: { kind: "primitive", deviceClass: "resistor" },
            parameters: { value: "1k" },
          },
        });
        for (const pin of ["1", "2"])
          document!.nets.push({
            id: id + "-" + pin,
            terminals: [{ instanceId: id, pinName: pin }],
          });
      }
      const result = createEdaSourceV3Export(
        parseProject(serializeProject(project)),
        "arrays",
      );
      if (!collapsed) {
        expect(result).toMatchObject({
          status: "blocked",
          diagnostics: expect.arrayContaining([
            expect.objectContaining({
              code: "EDA_SOURCE_UNPLACED",
              objectIds: ["up-1"],
            }),
            expect.objectContaining({
              code: "EDA_SOURCE_UNPLACED",
              objectIds: ["down-0"],
            }),
          ]),
        });
        expect(result).not.toHaveProperty("file");
        return;
      }
      if (result.status !== "ready")
        throw new Error(JSON.stringify(result.diagnostics));
      const [cell] = result.source.circuits;
      expect(cell!.instanceGroups).toEqual([
        {
          id: "forward",
          referencePrefix: "RF",
          leaderId: "up-0",
          memberIds: ["up-0", "up-1"],
          collapsed: true,
        },
        {
          id: "reverse",
          referencePrefix: "RR",
          leaderId: "down-1",
          memberIds: ["down-1", "down-0"],
          collapsed: true,
        },
      ]);
      const follower = cell!.instances.find(({ id }) => id === "down-0")!;
      expect(follower).toMatchObject({
        reference: "RR0",
        sourcePosition: null,
        sourceTransform: null,
        nodes: [
          { netId: "down-0-1", sourcePoint: null },
          { netId: "down-0-2", sourcePoint: null },
        ],
      });
    },
  );

  it("refuses a generated child supply even on an unplaced collapsed call", () => {
    const project = parseProject(read("eda-source-v3-golden.icproj.json"));
    const parent = project.documents.find((item) => item.id === "parent")!;
    const child = project.documents.find((item) => item.id === "child")!;
    const ground = {
      id: "ground",
      symbolId: "ground",
      placement: {
        position: { x: 0, y: 100 },
        rotation: 0,
        mirror: "none",
      },
    } as const;
    child.instances.push(ground);
    child.nets.push({
      id: "child-ground",
      terminals: [{ instanceId: "ground", pinName: "0" }],
    });
    const follower = parent.instances.find((item) => item.id === "child-call")!;
    const leader = {
      ...structuredClone(follower),
      id: "leader",
      reference: "X0",
    };
    follower.placement = null;
    parent.instances.push(leader);
    parent.instanceGroups = [
      {
        id: "calls",
        memberIds: [leader.id, follower.id],
        collapsed: true,
      },
    ];
    for (const net of parent.nets) {
      const bit = net.terminals.find(
        ({ instanceId }) => instanceId === follower.id,
      );
      if (bit) net.terminals.push({ ...bit, instanceId: leader.id });
    }

    const result = createEdaSourceV3Export(
      parseProject(serializeProject(project)),
      "parent",
    );
    expect(result).toMatchObject({
      status: "blocked",
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "EDA_SOURCE_UNDRAWN_SUPPLY",
          objectIds: [follower.id],
        }),
      ]),
    });
    expect(result).not.toHaveProperty("file");
  });

  it("takes a stranded MOS body from effective netlist connectivity", () => {
    const project = createEmptyProject("bulk", "Bulk", "main");
    const cell = project.documents[0]!;
    cell.instances.push(
      {
        id: "M1",
        reference: "M1",
        symbolId: "nmos",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
        netlist: {
          binding: { kind: "model", deviceClass: "mos", name: "nmos_model" },
          parameters: { w: "1u", l: "150n" },
        },
        mosBulkBinding: { origin: "cell-default", netId: "residue" },
      },
      {
        id: "ground",
        symbolId: "ground",
        placement: { position: { x: 0, y: 40 }, rotation: 0, mirror: "none" },
      },
    );
    cell.nets.push(
      {
        id: "input",
        terminals: [
          { instanceId: "M1", pinName: "G" },
          { instanceId: "M1", pinName: "D" },
        ],
      },
      {
        id: "supply",
        terminals: [
          { instanceId: "M1", pinName: "S" },
          { instanceId: "ground", pinName: "0" },
        ],
      },
      { id: "residue", terminals: [{ instanceId: "M1", pinName: "B" }] },
    );
    const result = createEdaSourceV3Export(
      parseProject(serializeProject(project)),
      "main",
    );
    if (result.status !== "ready")
      throw new Error(JSON.stringify(result.diagnostics));
    const body = result.source.circuits[0]!.instances[0]!.nodes.find(
      ({ pinName }) => pinName === "B",
    );
    expect(body?.netId).toBe("supply");
  });

  it("keeps native external terminal IDs when their names differ only by case", () => {
    const project = createEmptyProject("case", "Case", "main");
    const cell = project.documents[0]!;
    project.modelSources = [
      {
        id: "native-model",
        language: "spectre",
        revision: 1,
        entry: "master.scs",
        dependencies: [],
        files: [
          {
            path: "master.scs",
            text: "simulator lang=spectre\nsubckt master (P p)\nR0 (P p) resistor r=1k\nends master\n",
          },
        ],
      },
    ];
    project.externalSubcircuitDefinitions.push({
      id: "master",
      name: "master",
      interfaceStatus: "declared",
      terminals: [
        { id: "uppercase", name: "P", direction: "input" },
        { id: "lowercase", name: "p", direction: "output" },
      ],
      formalParameters: [],
      implementation: {
        kind: "source",
        sourceId: "native-model",
        entry: "master",
      },
    });
    cell.instances.push({
      id: "X1",
      reference: "X1",
      symbolId: externalSubcircuitSymbolId("master"),
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "master" },
        parameters: {},
      },
    });
    for (const pinName of ["P", "p"])
      cell.nets.push({
        id: "net-" + pinName,
        terminals: [{ instanceId: "X1", pinName }],
      });
    const result = createEdaSourceV3Export(
      parseProject(serializeProject(project)),
      "main",
    );
    if (result.status !== "ready")
      throw new Error(JSON.stringify(result.diagnostics));
    expect(
      result.source.circuits[0]!.instances[0]!.nodes.map(
        ({ terminal, netId }) => [terminal?.id, netId],
      ),
    ).toEqual([
      ["uppercase", "net-P"],
      ["lowercase", "net-p"],
    ]);
  });

  it("keeps generated ground separate from an authored port with the same candidate ID", () => {
    const project = parseProject(read("eda-source-v3-golden.icproj.json"));
    const child = project.documents.find((item) => item.id === "child")!;
    child.netlist!.terminals[0]!.id = "generated:net-gnd";
    child.instances.push({
      id: "ground",
      symbolId: "ground",
      placement: { position: { x: 0, y: 100 }, rotation: 0, mirror: "none" },
    });
    child.nets.push({
      id: "net-gnd",
      terminals: [{ instanceId: "ground", pinName: "0" }],
    });
    const result = createEdaSourceV3Export(
      parseProject(serializeProject(project)),
      "child",
    );
    if (result.status !== "ready")
      throw new Error(JSON.stringify(result.diagnostics));
    const [cell] = result.source.circuits;
    const ids = cell!.ports.map(({ id }) => id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(cell!.ports[0]!.id).toBe("generated:net-gnd");
    expect(
      cell!.sourceGeometry.portOccurrences.find(
        ({ occurrenceId }) => occurrenceId === "ground",
      )?.portId,
    ).toBe(cell!.ports[1]!.id);
  });
});
