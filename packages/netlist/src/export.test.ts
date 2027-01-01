import { describe, expect, it } from "vitest";
import {
  createEmptyDocument,
  createEmptyProject,
  createSimulationFolder,
} from "@icm/model";
import type { SchematicDocument } from "@icm/model";
import { deviceDescriptor } from "@icm/devices";
import { importSpiceSources } from "@icm/spice";
import { analyzeDesignNetlist } from "./extract.js";
import { resolveDocumentLogicalNets } from "@icm/derived";
import { serializeProject } from "@icm/project-protocol";
import { printDesignNetlist } from "./printers.js";
import {
  createDesignNetlistExport,
  designExtractsNetlist,
  unfinishedDrawingDiagnostics,
} from "./export.js";
import {
  externalModelFixture,
  expectModelSourceMapping,
} from "./external-model-fixture.test-support.js";

it("locates every generated Net name with work proportional to the drawing", () => {
  function exportUnnamedNets(count: number) {
    const project = createEmptyProject("unnamed", "Unnamed Nets");
    const document = project.documents[0]!;
    let reads = 0;
    const ids = Array.from({ length: count }, (_, index) => `net-${index}`);
    document.nets = ids.map((id) => ({
      get id() {
        reads++;
        return id;
      },
      terminals: [],
    }));
    const result = createDesignNetlistExport(project);
    expect(result.status).toBe("ready");
    expect(result.diagnostics.map(({ primary }) => primary)).toEqual(
      ids.sort().map((objectId) => ({
        documentId: document.id,
        kind: "net",
        hierarchyPath: [],
        objectId,
      })),
    );
    return reads;
  }
  const small = exportUnnamedNets(128);
  expect(exportUnnamedNets(256)).toBeLessThan(3 * small);
});

it("locates a blocked export within each Cell using only its first diagnostic object", () => {
  const project = createEmptyProject("cells", "Cells");
  const top = project.documents[0]!;
  const child = createEmptyDocument("child", "Child");
  project.documents.push(child);
  top.netlist!.name = "Stage";
  child.netlist!.name = "STAGE";
  top.nets.push({ id: "shared", terminals: [] });
  child.nets.push(
    { id: "shared", terminals: [] },
    { id: child.id, terminals: [] },
  );
  child.instances.push({
    id: "shared",
    symbolId: "resistor",
    reference: "R1",
    placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
  });
  const result = createDesignNetlistExport(project, { uncalledCells: true });
  expect(result.status).toBe("blocked");
  const locators = result.diagnostics
    .filter(({ code }) => code === "GENERATED_NET_NAME")
    .map(({ primary }) => [primary.documentId, primary.kind, primary.objectId]);
  expect(locators).toEqual(
    expect.arrayContaining([
      [top.id, "net", "shared"],
      [child.id, "instance", "shared"],
      [child.id, "net", child.id],
    ]),
  );
  expect(
    result.diagnostics.find(({ code }) => code === "DUPLICATE_CELL_NAME"),
  ).toMatchObject({
    objectIds: [top.id, child.id],
    primary: { documentId: child.id, kind: "document", objectId: child.id },
  });
});

describe("complete external model export", () => {
  it("refuses an inferred legacy interface even when experiments contain its body", () => {
    const project = externalModelFixture();
    const source = project.modelSources![0]!;
    delete project.externalSubcircuitDefinitions[0]!.implementation;
    project.externalSubcircuitDefinitions[0]!.interfaceStatus =
      "inferred-positional";
    delete project.modelSources;
    const folder = createSimulationFolder({
      id: "old",
      name: "Legacy experiment",
      profileId: "local",
      documentId: project.topDocumentId,
    });
    folder.input.files.push(...source.files);
    project.simulationFolders.push(folder);
    const result = createDesignNetlistExport(project);
    expect(result.status).toBe("blocked");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MODEL_LEGACY_IMPLEMENTATION_UNVERIFIED",
        severity: "error",
      }),
    );
    expect(designExtractsNetlist(project)).toBe(false);
  });

  it("prints a call without its body for an interchange file, and reports it", () => {
    const project = externalModelFixture();
    delete project.externalSubcircuitDefinitions[0]!.implementation;
    delete project.modelSources;
    const name = project.externalSubcircuitDefinitions[0]!.name;
    const result = createDesignNetlistExport(project, {
      callsWithoutBodies: true,
    });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(` ${name}`);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MODEL_LEGACY_IMPLEMENTATION_UNVERIFIED",
        severity: "warning",
      }),
    );
  });

  // #1933: only a source the conversion refuses goes in as SPICE.
  it("writes a SPICE model Spectre conversion refuses as SPICE, its bytes mapped to their owners", () => {
    const project = externalModelFixture();
    const result = createDesignNetlistExport(project, {
      format: "spectre",
      includeLocations: true,
    });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MODEL_SOURCE_SPICE_SECTION",
        severity: "warning",
      }),
    );
    expect(result.file.text).toMatch(
      /^simulator lang=spice\n\.subckt helper A B\n[^]*^BOUT B A V=\{gain\*v\(A,B\)\}\n[^]*^\.ends gain_block\nsimulator lang=spectre\n$/mu,
    );
    expectModelSourceMapping(
      result.file.text,
      result.locations.modelSources!,
      project.modelSources![0]!,
    );

    const converts = externalModelFixture();
    converts.modelSources![0]!.files[0]!.text =
      converts.modelSources![0]!.files[0]!.text.replace(
        "BOUT B A V={gain*v(A,B)}",
        "ROUT B A 1k",
      );
    const converted = createDesignNetlistExport(converts, {
      format: "spectre",
    });
    expect(converted.status).toBe("ready");
    if (converted.status !== "ready") return;
    expect(converted.file.text).toMatch(/^ROUT \(B A\) resistor r=1000$/mu);
    expect(converted.file.text).not.toContain("simulator lang=spice");
    expect(converted.diagnostics.map((item) => item.code)).not.toContain(
      "MODEL_SOURCE_SPICE_SECTION",
    );
  });

  it("exports a declared placeholder by reference and emits applied bodies with exact mappings", () => {
    const project = externalModelFixture();
    project.externalSubcircuitDefinitions[0]!.implementation = {
      kind: "placeholder",
      sourceId: "source",
    };
    const structural = createDesignNetlistExport(project);
    expect(structural.status).toBe("ready");
    if (structural.status === "ready")
      expect(structural.file.text).not.toMatch(/^\.subckt gain_block\b/m);
    expect(designExtractsNetlist(project)).toBe(false);
    project.externalSubcircuitDefinitions[0]!.implementation = {
      kind: "source",
      sourceId: "source",
      entry: "gain_block",
    };
    const result = createDesignNetlistExport(project, {
      includeLocations: true,
    });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text.match(/^\.subckt gain_block\b/gm)).toHaveLength(1);
    expect(result.file.text.match(/^\.subckt helper\b/gm)).toHaveLength(1);
    expect(result.file.text).toContain("BOUT B A V={gain*v(A,B)}");
    expectModelSourceMapping(
      result.file.text,
      result.locations.modelSources!,
      project.modelSources![0]!,
    );
  });
});

function fixture() {
  const project = createEmptyProject(
    "export-project",
    "Differential pair",
    "main",
  );
  const document = project.documents[0]!;
  document.netlist!.name = "Main";
  for (const [reference, symbolId, parameters] of [
    ["M1", "nmos", { w: "1u", l: "150n", m: "1", nf: "1" }],
    ["M2", "nmos", { w: "1u", l: "150n", m: "1", nf: "1" }],
    ["R1", "resistor", {}],
    ["R2", "resistor", {}],
    ["I1", "current-source", {}],
  ] as const) {
    document.instances.push({
      id: reference,
      reference,
      symbolId,
      placement: null,
      netlist: { parameters: { ...parameters } },
    });
  }
  // An unnamed but complete connectivity graph exercises non-blocking warnings.
  const connections = [
    [
      ["M1", "D"],
      ["R1", "2"],
    ],
    [
      ["M2", "D"],
      ["R2", "2"],
    ],
    [["M1", "G"]],
    [["M2", "G"]],
    [
      ["R1", "1"],
      ["R2", "1"],
    ],
    [
      ["M1", "S"],
      ["M2", "S"],
      ["I1", "+"],
    ],
    [
      ["M1", "B"],
      ["M2", "B"],
      ["I1", "-"],
    ],
  ];
  document.nets = connections.map((terminals, i) => ({
    id: `net-${i}`,
    terminals: terminals.map(([instanceId, pinName]) => ({
      instanceId: instanceId!,
      pinName: pinName!,
    })),
  }));
  return project;
}

function completeFixture() {
  const project = fixture();
  for (const instance of project.documents[0]!.instances) {
    const netlist = instance.netlist!;
    if (instance.symbolId === "nmos") {
      netlist.binding = {
        kind: "model",
        deviceClass: "mos",
        name: "nmos_model",
      };
    } else if (instance.symbolId === "resistor")
      netlist.parameters.value = "10k";
    else netlist.parameters.dc = "100u";
  }
  return project;
}

function cards(text: string) {
  return text
    .split("\n")
    .filter((line) => !/^(?:\*|\/\/)/u.test(line))
    .join("\n")
    .trim();
}

describe("copy/export netlist projection", () => {
  it("leaves a legacy supply token unlinked when it names a different committed Net", () => {
    const project = createEmptyProject("power-provenance", "Power provenance");
    const document = project.documents[0]!;
    for (const [index, letter] of ["a", "b"].entries()) {
      const id = `R${index + 1}`;
      document.instances.push(
        {
          id,
          reference: id,
          symbolId: "resistor",
          placement: null,
          netlist: {
            binding: { kind: "primitive", deviceClass: "resistor" },
            parameters: { value: "1k" },
          },
        },
        { id: `supply-${letter}`, symbolId: "vdd-port", placement: null },
      );
      document.nets.push({
        id: `vdd-${letter}`,
        terminals: [
          { instanceId: id, pinName: "1" },
          { instanceId: `supply-${letter}`, pinName: "P" },
        ],
      });
    }
    document.instances.push({
      id: "E1",
      reference: "E1",
      symbolId: "vcvs",
      placement: null,
      netlist: {
        parameters: { gain: "2" },
        control: {
          kind: "voltage",
          positiveNetId: "vdd-b",
          negativeNetId: "shared-return",
        },
      },
    });
    document.nets[0]!.terminals.push({ instanceId: "E1", pinName: "+" });
    document.nets.push({
      id: "shared-return",
      terminals: [
        { instanceId: "R1", pinName: "2" },
        { instanceId: "R2", pinName: "2" },
        { instanceId: "E1", pinName: "-" },
      ],
    });
    const result = createDesignNetlistExport(project, {
      includeNodeLocations: true,
    });
    if (result.status !== "ready")
      throw new Error(JSON.stringify(result.diagnostics));
    expect(result.file.text).toMatch(/^R2 VDD /mu);
    expect(result.file.text).toMatch(/^E1 VDD (\S+) VDD \1 2$/mu);
    expect(
      result.locations.nodes
        ?.filter(
          (node) =>
            result.file.text.slice(node.startOffset, node.endOffset) === "VDD",
        )
        .map(({ instanceId, netId }) => [instanceId, netId]),
    ).toEqual([
      ["E1", "vdd-a"],
      ["R1", "vdd-a"],
    ]);
  });
  it.each([
    ["spice", "A_1_"],
    ["spectre", "A\\<1\\>"],
  ] as const)(
    "maps the exact %s node token to the correct logical Net and Cell",
    async (format, token) => {
      const path = "node-locations.spi";
      const source = [
        "Node locations",
        ".subckt child A<1> B",
        "Rchild A<1> B 1k",
        ".ends child",
        ".subckt top A<1> B",
        "X1 A<1> B child",
        "Rside A<1> B 2k",
        ".ends top",
        ".end",
      ].join("\n");
      const imported = await importSpiceSources(
        [{ path, bytes: new TextEncoder().encode(source) }],
        path,
      );
      expect(imported.successful).toBe(true);
      const project = imported.project!;
      const before = serializeProject(project);
      const withLocations = createDesignNetlistExport(project, {
        format,
        includeNodeLocations: true,
      });
      const plain = createDesignNetlistExport(project, { format });
      if (withLocations.status !== "ready" || plain.status !== "ready")
        throw new Error(JSON.stringify(withLocations.diagnostics));
      expect(withLocations.file.text).toBe(plain.file.text);
      expect(plain.locations.nodes).toBeUndefined();
      const fieldsOnly = createDesignNetlistExport(project, {
        format,
        includeLocations: true,
      });
      expect(
        fieldsOnly.status === "ready" && fieldsOnly.locations.nodes,
      ).toBeUndefined();
      const top = project.documents.find((doc) => doc.netlist?.name === "top")!;
      const child = project.documents.find(
        (doc) => doc.netlist?.name === "child",
      )!;
      const idFor = (document: SchematicDocument) =>
        resolveDocumentLogicalNets(document).groups.find(
          ({ name }) => name === "A<1>",
        )!.id;
      const spans = withLocations.locations.nodes!.filter(
        ({ startOffset, endOffset }) =>
          withLocations.file.text.slice(startOffset, endOffset) === token,
      );
      expect(
        spans.filter(
          ({ documentId, netId }) =>
            documentId === top.id && netId === idFor(top),
        ),
      ).toHaveLength(2);
      expect(
        spans.filter(
          ({ documentId, netId }) =>
            documentId === child.id && netId === idFor(child),
        ),
      ).toHaveLength(1);
      const caller = top.instances.find(({ reference }) => reference === "X1")!;
      expect(
        spans.find(
          ({ instanceId, documentId }) =>
            instanceId === caller.id && documentId === top.id,
        )?.endpoint,
      ).toMatchObject({
        kind: "terminal",
        instanceId: caller.id,
        pinName: "A<1>",
      });
      expect(serializeProject(project)).toBe(before);
    },
  );
  it("round-trips a fixed-width SKY130 load with its substrate on VSS", async () => {
    const master = "sky130_fd_pr__res_xhigh_po";
    const path = "load.spi";
    const roundTrip = async (text: string) => {
      const imported = await importSpiceSources(
        [{ path, bytes: new TextEncoder().encode(text) }],
        path,
      );
      expect(imported.successful, JSON.stringify(imported.diagnostics)).toBe(
        true,
      );
      const exported = createDesignNetlistExport(imported.project!, {
        format: "spice",
      });
      if (exported.status !== "ready")
        throw new Error(JSON.stringify(exported.diagnostics));
      expect(exported.file.text).toContain(
        `XR1 vdd vout vss ${master} w=0.35 l=13.15`,
      );
      return exported.file.text;
    };
    const first = await roundTrip(`.subckt common_source vin vout vdd vss
XR1 vdd vout vss ${master}_0p35 w=0.35 l=13.15
XM1 vout vin vss vss sky130_fd_pr__nfet_01v8 w=1.6 l=0.15
.ends common_source`);
    await roundTrip(first);
  });

  it("imports E/G control nodes and F/H voltage-probe identity as typed relations", async () => {
    const imported = await importSpiceSources(
      [
        {
          path: "controlled.spi",
          bytes: new TextEncoder().encode(
            "Controlled sources\nV1 sense 0 DC 0\nE1 out 0 cp cn 2\nG1 out 0 cp cn 3m\nF1 out 0 V1 4\nH1 out 0 V1 5k\n.end\n",
          ),
        },
      ],
      "controlled.spi",
    );
    expect(imported.successful).toBe(true);
    const document = imported.project!.documents[0]!;
    const byName = (name: string) =>
      document.instances.find((instance) => instance.reference === name)!;
    expect(byName("E1").netlist?.control).toEqual({
      kind: "voltage",
      positiveNetId: expect.any(String),
      negativeNetId: expect.any(String),
    });
    expect(byName("G1").netlist?.control).toEqual(
      byName("E1").netlist?.control,
    );
    expect(byName("F1").netlist?.control).toEqual({
      kind: "current",
      sensorInstanceId: byName("V1").id,
    });
    expect(byName("H1").netlist?.control).toEqual(
      byName("F1").netlist?.control,
    );
    expect(
      document.nets
        .flatMap((net) => net.terminals)
        .filter((terminal) => terminal.instanceId === byName("E1").id),
    ).toHaveLength(2);
    const exported = createDesignNetlistExport(imported.project!);
    expect(exported.status).toBe("ready");
    if (exported.status === "ready") {
      expect(exported.file.text).toMatch(/^E1\s+\S+\s+\S+\s+\S+\s+\S+\s+2$/mu);
      expect(exported.file.text).toMatch(/^F1\s+\S+\s+\S+\s+V1\s+4$/mu);
    }
  });
  it.each(["spice", "spectre"] as const)(
    "exports four controlled-source relations in %s without reading the display formula",
    (format) => {
      const project = createEmptyProject("controlled", "Controlled");
      const document = project.documents[0]!;
      const source = [
        ["V1", "voltage-source", { dc: "0" }, undefined],
        [
          "E1",
          "vcvs",
          { gain: "2" },
          { kind: "voltage", positiveNetId: "cp", negativeNetId: "cn" },
        ],
        [
          "G1",
          "vccs",
          { gm: "3m" },
          { kind: "voltage", positiveNetId: "cp", negativeNetId: "cn" },
        ],
        [
          "F1",
          "cccs",
          { gain: "4" },
          { kind: "current", sensorInstanceId: "V1" },
        ],
        [
          "H1",
          "ccvs",
          { rm: "5k" },
          { kind: "current", sensorInstanceId: "V1" },
        ],
      ] as const;
      for (const [id, symbolId, parameters, control] of source)
        document.instances.push({
          id,
          reference: id,
          symbolId,
          placement: null,
          netlist: {
            parameters: { ...parameters },
            ...(control ? { control } : {}),
          },
        });
      document.nets = [
        {
          id: "op",
          terminals: source.map(([id]) => ({ instanceId: id, pinName: "+" })),
        },
        {
          id: "on",
          terminals: source.map(([id]) => ({ instanceId: id, pinName: "-" })),
        },
        { id: "cp", terminals: [] },
        { id: "cn", terminals: [] },
      ];
      const result = createDesignNetlistExport(project, { format });
      expect(result.status).toBe("ready");
      if (result.status !== "ready") return;
      if (format === "spice") {
        expect(result.file.text).toMatch(/^E1\s+\S+\s+\S+\s+\S+\s+\S+\s+2$/mu);
        expect(result.file.text).toMatch(/^G1\s+\S+\s+\S+\s+\S+\s+\S+\s+3m$/mu);
        expect(result.file.text).toMatch(/^F1\s+\S+\s+\S+\s+V1\s+4$/mu);
        expect(result.file.text).toMatch(/^H1\s+\S+\s+\S+\s+V1\s+5k$/mu);
      } else {
        expect(result.file.text).toContain("vcvs gain=2");
        expect(result.file.text).toContain("vccs gm=3m");
        expect(result.file.text).toContain("cccs gain=4 probe=V1");
        expect(result.file.text).toContain("ccvs gain=5k probe=V1");
      }
      document.instances[1]!.netlist!.control = { kind: "voltage" };
      expect(
        createDesignNetlistExport(project, { format }).diagnostics,
      ).toContainEqual(
        expect.objectContaining({ code: "MISSING_CONTROL_NET" }),
      );
      // A sensed Net that is gone is named by the source and side that used it.
      document.instances[1]!.netlist!.control = {
        kind: "voltage",
        positiveNetId: "cp",
        negativeNetId: "net-gone",
      };
      expect(
        createDesignNetlistExport(project, { format }).diagnostics,
      ).toContainEqual(
        expect.objectContaining({
          code: "INVALID_CONTROL_NET",
          message:
            "E1 senses a control Net (−) that is no longer in this Cell (net-gone); select E1's control Nets again",
        }),
      );
    },
  );
  it.each([
    // An Ammeter's stray value (pasted, or from an Agent) changes nothing.
    [
      "battery",
      "B1",
      { dc: "1.8", acMagnitude: "10m" },
      /^VB1 \S+ \S+ DC 1\.8 AC 10m/mu,
      /^B1 \(\S+ \S+\) vsource .*\bdc=1\.8\b/mu,
    ],
    [
      "ammeter",
      "A1",
      { dc: "5", acMagnitude: "1" },
      /^VA1 \S+ \S+ DC 0$/mu,
      /^A1 \(\S+ \S+\) vsource dc=0$/mu,
    ],
    [
      "microphone",
      "V1",
      {
        dc: "0",
        acMagnitude: "1m",
        waveform: "sin",
        offset: "0",
        amplitude: "10m",
        frequency: "1k",
      },
      /^V1 \S+ \S+ DC 0 AC 1m 0 SIN\(0 10m 1k\b/mu,
      /^V1 \(\S+ \S+\) vsource .*\btype=sine\b/mu,
    ],
  ] as const)(
    "exports a %s as an independent voltage source in SPICE and Spectre",
    (symbolId, reference, parameters, spice, spectre) => {
      const project = createEmptyProject(`${symbolId}-project`, symbolId);
      const document = project.documents[0]!;
      document.instances.push({
        id: reference,
        symbolId,
        reference,
        placement: null,
        netlist: { parameters: { ...parameters } },
      });
      document.nets = [
        {
          id: "positive",
          terminals: [{ instanceId: reference, pinName: "+" }],
        },
        {
          id: "negative",
          terminals: [{ instanceId: reference, pinName: "-" }],
        },
      ];
      for (const [format, card] of [
        ["spice", spice],
        ["spectre", spectre],
      ] as const) {
        const result = createDesignNetlistExport(project, { format });
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
        if (result.status !== "ready") return;
        expect(result.file.text).toMatch(card);
      }
    },
  );

  it.each(["spice", "spectre"] as const)(
    "exports a placed Sine Voltage Source as a SIN source in %s",
    (format) => {
      // As placed: each catalog default, the waveform among them.
      const placed = Object.fromEntries(
        deviceDescriptor("sine-voltage-source")!.parameters.flatMap(
          (parameter) =>
            parameter.defaultValue === undefined
              ? []
              : [[parameter.name, parameter.defaultValue]],
        ),
      );
      expect(placed.waveform).toBe("sin");
      // An older or Agent record without the waveform still means SIN.
      const unstated: Record<string, string> = { ...placed };
      delete unstated.waveform;
      for (const parameters of [placed, unstated]) {
        const project = createEmptyProject("sine-project", "Sine");
        const document = project.documents[0]!;
        document.instances.push({
          id: "V1",
          symbolId: "sine-voltage-source",
          reference: "V1",
          placement: null,
          netlist: { parameters },
        });
        document.nets = [
          { id: "positive", terminals: [{ instanceId: "V1", pinName: "+" }] },
          { id: "negative", terminals: [{ instanceId: "V1", pinName: "-" }] },
        ];
        const result = createDesignNetlistExport(project, { format });
        expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
        if (result.status !== "ready") return;
        if (format === "spice")
          expect(result.file.text).toMatch(
            /^V1\s+\S+\s+\S+\s+DC 1 SIN\(0 1 1k 0 0 0\)$/mu,
          );
        else expect(result.file.text).toContain("type=sine");
      }
    },
  );

  it.each(["spice", "spectre"] as const)(
    "exports a Microphone as an independent voltage source with its stimulus in %s",
    (format) => {
      const project = createEmptyProject("microphone-project", "Microphone");
      const document = project.documents[0]!;
      document.instances.push({
        id: "V1",
        symbolId: "microphone",
        reference: "V1",
        placement: null,
        netlist: {
          parameters: {
            dc: "0",
            acMagnitude: "1m",
            waveform: "sin",
            offset: "0",
            amplitude: "10m",
            frequency: "1k",
          },
        },
      });
      document.nets = [
        { id: "positive", terminals: [{ instanceId: "V1", pinName: "+" }] },
        { id: "negative", terminals: [{ instanceId: "V1", pinName: "-" }] },
      ];
      const result = createDesignNetlistExport(project, { format });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
      if (result.status !== "ready") return;
      if (format === "spice") {
        expect(result.file.text).toMatch(
          /^V1\s+\S+\s+\S+\s+DC 0 AC 1m 0 SIN\(0 10m 1k\b/mu,
        );
      } else {
        expect(result.file.text).toMatch(/^V1\s+\(\S+ \S+\)\s+vsource\s+/mu);
        expect(result.file.text).toContain("type=sine");
      }
    },
  );

  it.each([
    ["spice", "speaker", "R1", "8", /^R1\s+\S+\s+\S+\s+8$/mu],
    ["spectre", "speaker", "R1", "8", /^R1\s+\(\S+ \S+\)\s+resistor r=8$/mu],
    ["spice", "photoresistor", "R1", "10k", /^R1\s+\S+\s+\S+\s+10k$/mu],
    [
      "spectre",
      "photoresistor",
      "R1",
      "10k",
      /^R1\s+\(\S+ \S+\)\s+resistor r=10k$/mu,
    ],
    ["spice", "polarized-capacitor", "C1", "10u", /^C1\s+\S+\s+\S+\s+10u$/mu],
    [
      "spectre",
      "polarized-capacitor",
      "C1",
      "10u",
      /^C1\s+\(\S+ \S+\)\s+capacitor c=10u$/mu,
    ],
  ] as const)(
    "exports a %s %s as the passive it is",
    (format, symbolId, reference, value, card) => {
      const project = createEmptyProject("passive-project", symbolId);
      const document = project.documents[0]!;
      document.instances.push({
        id: reference,
        symbolId,
        reference,
        placement: null,
        netlist: { parameters: { value } },
      });
      document.nets = [
        { id: "a", terminals: [{ instanceId: reference, pinName: "1" }] },
        { id: "b", terminals: [{ instanceId: reference, pinName: "2" }] },
      ];
      const result = createDesignNetlistExport(project, { format });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
      if (result.status !== "ready") return;
      expect(result.file.text).toMatch(card);
    },
  );

  it.each(["spice", "spectre"] as const)(
    "exports an imported source whose function or AC clause stands without a DC value (%s)",
    async (format) => {
      const source = `
.subckt top a b c
V1 a 0 PULSE(0 1 0 1n 1n 5n 10n)
V2 b 0 SIN(0 1 1k)
V3 c 0 AC 1
R1 a b 1k
R2 b c 1k
.ends top
`;
      const imported = await importSpiceSources(
        [{ path: "srcs.spi", bytes: new TextEncoder().encode(source) }],
        "srcs.spi",
      );
      expect(imported.successful).toBe(true);
      const result = createDesignNetlistExport(imported.project!, { format });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
      if (result.status !== "ready") return;
      if (format === "spice") {
        expect(result.file.text).toMatch(/^V1 a \S+ PULSE\(0 1 0 1n/mu);
        expect(result.file.text).toMatch(/^V2 b \S+ SIN\(0 1 1k\b/mu);
        expect(result.file.text).toMatch(/^V3 c \S+ AC 1/mu);
        expect(result.file.text).not.toMatch(/\bDC\b/u);
      } else {
        expect(result.file.text).toMatch(
          /^V1 \(a \S+\) vsource type=pulse val0=0 val1=1 /mu,
        );
        expect(result.file.text).toMatch(/^V3 \(c \S+\) vsource mag=1/mu);
      }
    },
  );

  it("keeps a flat circuit's file-level .param as its top Cell's parameters", async () => {
    const source = `top param
.param rv=2k cv={1p*2}
R1 a 0 {rv}
C1 a 0 {cv}
V1 a 0 1
`;
    const imported = await importSpiceSources(
      [{ path: "topparam.cir", bytes: new TextEncoder().encode(source) }],
      "topparam.cir",
    );
    expect(imported.successful).toBe(true);
    const top = imported.project!.documents.find(
      (document) => document.id === imported.project!.topDocumentId,
    )!;
    expect(top.netlist?.formalParameters).toEqual([
      { name: "rv", defaultValue: "2k" },
      { name: "cv", defaultValue: "{1p*2}" },
    ]);
    const result = createDesignNetlistExport(imported.project!);
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toMatch(/\brv=2k\b/u);
    expect(result.file.text).toContain("cv={1p*2}");
  });

  it("requires an authored DC value on an older Battery drawing", () => {
    const project = createEmptyProject("battery-project", "Battery");
    project.documents[0]!.instances.push({
      id: "B1",
      symbolId: "battery",
      reference: "B1",
      placement: null,
      netlist: { parameters: {} },
    });
    const result = createDesignNetlistExport(project);
    expect(result.status).toBe("blocked");
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "MISSING_REQUIRED_PARAMETER",
        parameter: "dc",
      }),
    );
  });

  it("blocks missing hierarchy values without writing placeholder output", async () => {
    const source = `
.subckt leaf OUT IN params: scale=2
R1 OUT IN 10k
.ends leaf
.subckt top A B
X1 B A leaf scale=3
R1 A B 5k
.ends top
`;
    const imported = await importSpiceSources(
      [{ path: "circuit.spi", bytes: new TextEncoder().encode(source) }],
      "circuit.spi",
    );
    expect(imported.successful).toBe(true);
    const project = imported.project!;
    for (const document of project.documents) {
      delete document.instances.find((item) => item.reference === "R1")!
        .netlist!.parameters.value;
    }
    const before = structuredClone(project);
    const result = createDesignNetlistExport(project);
    expect(result.status).toBe("blocked");
    expect(
      result.diagnostics.filter(
        (item) => item.code === "MISSING_REQUIRED_PARAMETER",
      ),
    ).toHaveLength(2);
    expect(project).toEqual(before);
    expect(createDesignNetlistExport(project)).toEqual(result);
  });

  it.each(["spice", "spectre"] as const)(
    "blocks five explicit missing fields in %s without mutating the circuit",
    (format) => {
      const project = fixture();
      const before = structuredClone(project);
      const strict = analyzeDesignNetlist(project, { format });
      expect(strict.ir).toBeNull();
      expect(
        strict.diagnostics.filter((d) => d.severity === "error"),
      ).toHaveLength(5);
      const result = createDesignNetlistExport(project, { format });
      expect(result.status).toBe("blocked");
      expect(
        result.diagnostics.filter((item) => item.severity === "error"),
      ).toHaveLength(5);
      expect(project).toEqual(before);
      expect(analyzeDesignNetlist(project, { format })).toEqual(strict);
      expect(createDesignNetlistExport(project, { format })).toEqual(result);
    },
  );

  it.each(["spice", "spectre"] as const)(
    "keeps complete %s cards unchanged and keeps warnings outside the code",
    (format) => {
      const project = completeFixture();
      const strict = analyzeDesignNetlist(project, { format });
      const result = createDesignNetlistExport(project, { format });
      expect(result.status).toBe("ready");
      if (result.status !== "ready") return;
      expect(cards(result.file.text)).toBe(
        cards(printDesignNetlist(format, strict.ir!).text),
      );
      expect(result.file.text).not.toMatch(/^(?:\*|\/\/)/mu);
      // An unnamed internal Net's exported name is information (#1301).
      const generated = result.diagnostics.filter(
        (item) => item.code === "GENERATED_NET_NAME",
      );
      expect(generated.length).toBeGreaterThan(0);
      expect(generated.every((item) => item.severity === "info")).toBe(true);
      expect(
        result.file.text.startsWith(
          format === "spice" ? "\n" : "simulator lang=spectre\n",
        ),
      ).toBe(true);
    },
  );

  // From a complete circuit, so the defect alone blocks the export. Open pins,
  // wrong bindings and incomplete waveforms are refused in current-contract
  // and source-waveform tests.
  it.each([
    ["unknown-symbol", "MISSING_DEVICE_DEFINITION"],
    ["missing-cell", "MISSING_CELL_INTERFACE"],
  ] as const)(
    "rejects %s instead of silently omitting circuit data",
    (defect, code) => {
      const project = completeFixture();
      const document = project.documents[0]!;
      if (defect === "unknown-symbol")
        document.instances[0]!.symbolId = "unreviewed-symbol";
      if (defect === "missing-cell") document.netlist = undefined;
      const before = structuredClone(project);
      const result = createDesignNetlistExport(project);
      expect(result.status).toBe("blocked");
      expect(result.diagnostics.map((item) => item.code)).toContain(code);
      expect(project).toEqual(before);
    },
  );
});

describe("a Named Ground", () => {
  /** R1 from a ground to a Named Ground; the marker's own claim, if any. */
  function namedGroundCell(claim?: string) {
    const document = createEmptyDocument("main", "dut");
    document.instances.push(
      {
        id: "R1",
        symbolId: "resistor",
        reference: "R1",
        netlist: { parameters: { value: "1k" } },
        placement: null,
      },
      { id: "GND1", symbolId: "ground", placement: null },
      { id: "VSS1", symbolId: "named-ground", placement: null },
    );
    document.nets.push(
      {
        id: "net-gnd",
        terminals: [
          { instanceId: "GND1", pinName: "0" },
          { instanceId: "R1", pinName: "1" },
        ],
      },
      {
        id: "net-vss",
        terminals: [
          { instanceId: "VSS1", pinName: "P" },
          { instanceId: "R1", pinName: "2" },
        ],
      },
    );
    document.connectivityEvidence.push({
      id: "gnd-claim",
      kind: "name-claim",
      netId: "net-gnd",
      name: "0",
      scope: "global",
      powerDomain: "ground",
      owner: { kind: "power-marker", objectId: "GND1" },
    });
    if (claim)
      document.connectivityEvidence.push({
        id: "vss-claim",
        kind: "name-claim",
        netId: "net-vss",
        name: claim,
        scope: "global",
        powerDomain: "vdd",
        owner: { kind: "power-marker", objectId: "VSS1" },
      });
    const project = createEmptyProject("named-ground", "Named ground", "main");
    project.documents = [document];
    return project;
  }

  it.each([
    [undefined, "VSS"],
    ["AGND", "AGND"],
  ] as const)(
    "prints the net it names (claim %s) as %s, never ground",
    (claim, name) => {
      const result = createDesignNetlistExport(namedGroundCell(claim), {
        format: "spice",
      });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
      if (result.status !== "ready") return;
      // The Cell's ground takes its added pin, by a name the supply leaves
      // free (GND beside a VSS); the Named Ground's net is its own.
      const [, ground] =
        result.file.text.match(new RegExp(`^R1 (\\S+) ${name} 1k$`, "mu")) ??
        [];
      expect(ground).toBe(name === "VSS" ? "GND" : "VSS");
      expect(result.file.text).toContain(`.subckt dut ${ground}\n`);
      expect(result.file.text).toMatch(new RegExp(`^\\.global ${name}$`, "mu"));
    },
  );
});

describe("ground as the Cell's own pin", () => {
  /** One NMOS with a drawn ground, a declared VDD Port, and an output Port. */
  function cellWithGround(id = "main", name = "dut") {
    const document = createEmptyDocument(id, name);
    document.netlist!.name = name;
    document.instances.push(
      {
        id: "M1",
        symbolId: "nmos",
        reference: "M1",
        netlist: {
          binding: { kind: "model", deviceClass: "mos", name: "NMOS" },
          parameters: { w: "1u", l: "150n", m: "1", nf: "1" },
        },
        placement: null,
      },
      { id: "GND1", symbolId: "ground", placement: null },
      // The VDD Symbol is the formal pin here, the way a drawing that hands
      // its supply to a caller states it; a global VDD Net and a Cell pin on
      // the same Net is a contract conflict, not a supply.
      { id: "VDD1", symbolId: "vdd-port", placement: null },
      { id: "POUT", symbolId: "port", placement: null },
    );
    document.nets.push(
      {
        id: "net-vdd",
        terminals: [
          { instanceId: "VDD1", pinName: "P" },
          { instanceId: "M1", pinName: "G" },
        ],
      },
      {
        id: "net-out",
        terminals: [
          { instanceId: "POUT", pinName: "P" },
          { instanceId: "M1", pinName: "D" },
        ],
      },
      {
        id: "net-gnd",
        terminals: [
          { instanceId: "GND1", pinName: "0" },
          { instanceId: "M1", pinName: "S" },
          { instanceId: "M1", pinName: "B" },
        ],
      },
    );
    document.netlist!.terminals.push(
      {
        id: "terminal-vdd",
        name: "VDD",
        netId: "net-vdd",
        direction: "inout",
        interfaceInstanceIds: ["VDD1"],
      },
      {
        id: "terminal-out",
        name: "OUT",
        netId: "net-out",
        direction: "output",
        interfaceInstanceIds: ["POUT"],
      },
    );
    document.connectivityEvidence.push({
      id: "gnd-claim",
      kind: "name-claim",
      netId: "net-gnd",
      name: "0",
      scope: "global",
      powerDomain: "ground",
      owner: { kind: "power-marker", objectId: "GND1" },
    });
    return document;
  }

  it("states ground as a VSS pin after the supplies", () => {
    // A block somebody else reads should say where its reference comes from
    // instead of reaching for the caller's global node.
    const project = createEmptyProject("vss", "VSS", "main");
    project.documents = [cellWithGround()];
    const result = createDesignNetlistExport(project, { format: "spice" });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(".subckt dut VDD VSS OUT\n");
    // Source and body both read the pin, and node 0 is gone from the Cell.
    expect(result.file.text).toMatch(/M1 OUT VDD VSS VSS NMOS/u);
    expect(result.file.text).not.toMatch(/(?:^|\s)0(?:\s|$)/u);
  });

  it.each(["spice", "spectre"] as const)(
    "exports a shared rail as a local supply pin first, including callers in %s",
    (format) => {
      const project = createEmptyProject("supply-pins", "Supply pins", "top");
      const leaf = cellWithGround("leaf", "leaf");
      // Reproduce older drawings whose signal pins precede a VDD Pin while
      // a separate VDD rail gives the same logical supply a global identity.
      leaf.netlist!.terminals.reverse();
      leaf.instances.push({
        id: "rail",
        symbolId: "vdd-port",
        placement: null,
      });
      leaf.nets.push({
        id: "rail-net",
        terminals: [{ instanceId: "rail", pinName: "P" }],
      });
      leaf.connectivityEvidence.push({
        id: "rail-claim",
        kind: "name-claim",
        netId: "rail-net",
        name: "VDD",
        scope: "global",
        powerDomain: "vdd",
        owner: { kind: "power-marker", objectId: "rail" },
      });
      const top = cellWithGround("top", "top");
      top.netlist!.terminals.reverse();
      top.instances.push({
        id: "X1",
        reference: "X1",
        symbolId: "cell-symbol",
        placement: null,
        netlist: {
          binding: { kind: "subcircuit", childDocumentId: "leaf" },
          parameters: {},
        },
      });
      top.nets
        .find((net) => net.id === "net-out")!
        .terminals.push({ instanceId: "X1", pinName: "OUT" });
      top.nets
        .find((net) => net.id === "net-vdd")!
        .terminals.push({ instanceId: "X1", pinName: "VDD" });
      project.documents = [top, leaf];
      const before = structuredClone(project);
      const result = createDesignNetlistExport(project, { format });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
      if (result.status !== "ready") return;
      expect(result.file.text).not.toMatch(/(?:^|\n)\.?global\b/u);
      for (const name of ["leaf", "top"])
        expect(result.file.text).toContain(
          format === "spice"
            ? `.subckt ${name} VDD VSS OUT\n`
            : `subckt ${name} (VDD VSS OUT)\n`,
        );
      expect(result.file.text).toContain(
        format === "spice" ? "X1 VDD VSS OUT leaf" : "X1 (VDD VSS OUT) leaf",
      );
      expect(project).toEqual(before);
    },
  );

  it("gives a parent and its child the same reference", () => {
    // Both sides derive the pin from the Documents, so a call cannot pass its
    // nodes in one order while the definition expects another.
    const project = createEmptyProject("vss-hier", "VSS hierarchy", "top");
    const child = cellWithGround("child", "leaf");
    const top = createEmptyDocument("top", "top");
    top.netlist!.name = "top";
    top.instances.push(
      {
        id: "X1",
        symbolId: "child-symbol",
        reference: "X1",
        netlist: {
          binding: { kind: "subcircuit", childDocumentId: "child" },
          parameters: {},
        },
        placement: null,
      },
      { id: "GND2", symbolId: "ground", placement: null },
      { id: "PIN", symbolId: "port", placement: null },
    );
    top.nets.push(
      {
        id: "top-vdd",
        terminals: [{ instanceId: "X1", pinName: "VDD" }],
      },
      {
        id: "top-out",
        terminals: [
          { instanceId: "X1", pinName: "OUT" },
          { instanceId: "PIN", pinName: "P" },
        ],
      },
      { id: "top-gnd", terminals: [{ instanceId: "GND2", pinName: "0" }] },
    );
    top.connectivityEvidence.push({
      id: "top-gnd-claim",
      kind: "name-claim",
      netId: "top-gnd",
      name: "0",
      scope: "global",
      powerDomain: "ground",
      owner: { kind: "power-marker", objectId: "GND2" },
    });
    top.netlist!.terminals.push({
      id: "terminal-io",
      name: "IO",
      netId: "top-out",
      direction: "inout",
      interfaceInstanceIds: ["PIN"],
    });
    project.documents = [top, child];

    const result = createDesignNetlistExport(project, { format: "spice" });
    const text = result.status === "ready" ? result.file.text : "";
    expect(result.status).toBe("ready");
    expect(text).toContain(".subckt leaf VDD VSS OUT\n");
    expect(text).toContain(".subckt top VSS IO\n");
    // The call carries the caller's own ground where the definition puts it.
    expect(text).toMatch(/X1 \S+ VSS \S+ leaf/u);
  });

  it("recognizes a drawn Ground marker that carries no stored claim", () => {
    // Most drawings are this: the marker is on the page and the claim record
    // that names its Net `0` is recovered by the export view rather than
    // persisted. Asking the unrecovered Document answers "no ground" and the
    // Cell would print `0` with no pin to reach it by.
    const project = createEmptyProject("vss-marker", "VSS marker", "main");
    const document = cellWithGround();
    document.connectivityEvidence = document.connectivityEvidence.filter(
      (evidence) => evidence.id !== "gnd-claim",
    );
    project.documents = [document];

    const result = createDesignNetlistExport(project, { format: "spice" });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(".subckt dut VDD VSS OUT\n");
    expect(result.file.text).toMatch(/M1 OUT VDD VSS VSS NMOS/u);
  });

  it("keeps a pin the author already gave ground", () => {
    const project = createEmptyProject("vss-own", "VSS own", "main");
    const document = cellWithGround();
    document.instances.push({ id: "PGND", symbolId: "port", placement: null });
    document.nets
      .find((net) => net.id === "net-gnd")!
      .terminals.push({ instanceId: "PGND", pinName: "P" });
    document.netlist!.terminals.push({
      id: "terminal-gnd",
      name: "GNDA",
      netId: "net-gnd",
      direction: "inout",
      interfaceInstanceIds: ["PGND"],
    });
    project.documents = [document];

    const result = createDesignNetlistExport(project, { format: "spice" });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    // One reference, under the author's own name, and no second pin for it.
    expect(result.file.text).toContain(".subckt dut VDD GNDA OUT\n");
    expect(result.file.text).not.toMatch(/\bVSS\b/u);
    // The node takes that pin's name too, so nothing inside is left reaching
    // for the global reference under another name.
    expect(result.file.text).toMatch(/M1 OUT VDD GNDA GNDA NMOS/u);
    expect(result.file.text).not.toMatch(/(?:^|\s)0(?:\s|$)/u);
  });

  /** A caller of `child` wiring each of its Pins to a Port of the same name. */
  function callerOf(child: SchematicDocument, pins: readonly string[]) {
    const top = createEmptyDocument("top", "top");
    top.netlist!.name = "top";
    top.instances.push({
      id: "X1",
      reference: "X1",
      symbolId: "cell-symbol",
      placement: null,
      netlist: {
        binding: { kind: "subcircuit", childDocumentId: child.id },
        parameters: {},
      },
    });
    for (const pin of pins) {
      top.instances.push({ id: `P-${pin}`, symbolId: "port", placement: null });
      top.nets.push({
        id: `top-${pin}`,
        terminals: [
          { instanceId: "X1", pinName: pin },
          { instanceId: `P-${pin}`, pinName: "P" },
        ],
      });
      top.netlist!.terminals.push({
        id: `terminal-top-${pin}`,
        name: `${pin}_top`,
        netId: `top-${pin}`,
        direction: "inout",
        interfaceInstanceIds: [`P-${pin}`],
      });
    }
    return top;
  }

  it("keeps a call to a Cell whose author gave ground a pin to that Cell's pins", () => {
    const project = createEmptyProject("vss-own-call", "VSS own call", "top");
    const leaf = cellWithGround("leaf", "leaf");
    leaf.instances.push({ id: "PGND", symbolId: "port", placement: null });
    leaf.nets
      .find((net) => net.id === "net-gnd")!
      .terminals.push({ instanceId: "PGND", pinName: "P" });
    leaf.netlist!.terminals.push({
      id: "terminal-gnd",
      name: "GNDA",
      netId: "net-gnd",
      direction: "inout",
      interfaceInstanceIds: ["PGND"],
    });
    project.documents = [callerOf(leaf, ["VDD", "OUT", "GNDA"]), leaf];
    const result = createDesignNetlistExport(project, { format: "spice" });
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(".subckt leaf VDD GNDA OUT\n");
    // Three nodes for three pins: the author's ground pin is the reference.
    expect(result.file.text).toMatch(/^X1 \S+ \S+ \S+ leaf$/mu);
  });

  it("names ground's pin GND when the Cell has another Net called VSS (#1353)", () => {
    // A Cell with ± supplies draws ground and a Port VSS, its negative
    // supply. The added ground pin took the same name: the interface read
    // `VDD VSS VSS OUT` and every node of both Nets was VSS, shorting the
    // negative supply to ground inside the Cell.
    const project = createEmptyProject("vss-taken", "VSS taken", "top");
    const leaf = cellWithGround("leaf", "leaf");
    leaf.instances.push(
      { id: "PVSS", symbolId: "port", placement: null },
      {
        id: "R1",
        symbolId: "resistor",
        reference: "R1",
        placement: null,
        netlist: {
          binding: { kind: "primitive", deviceClass: "resistor" },
          parameters: { value: "1k" },
        },
      },
    );
    leaf.nets.push({
      id: "net-vss",
      terminals: [
        { instanceId: "PVSS", pinName: "P" },
        { instanceId: "R1", pinName: "1" },
      ],
    });
    leaf.nets
      .find((net) => net.id === "net-out")!
      .terminals.push({ instanceId: "R1", pinName: "2" });
    leaf.netlist!.terminals.push({
      id: "terminal-vss",
      name: "Vss",
      netId: "net-vss",
      direction: "inout",
      interfaceInstanceIds: ["PVSS"],
    });
    project.documents = [callerOf(leaf, ["VDD", "OUT", "Vss"]), leaf];
    const result = createDesignNetlistExport(project, { format: "spice" });
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(".subckt leaf VDD GND Vss OUT\n");
    // Ground's nodes and the negative supply's stay apart.
    expect(result.file.text).toMatch(/M1 OUT VDD GND GND NMOS/u);
    expect(result.file.text).toMatch(/R1 Vss OUT 1k/u);
    // The call carries the caller's own ground, VSS there, at the GND pin.
    expect(result.file.text).toContain(".subckt top VSS ");
    expect(result.file.text).toMatch(/^X1 VDD_top VSS Vss_top OUT_top leaf$/mu);
    expect(
      result.diagnostics.filter((item) => item.code === "GROUND_PIN_RENAMED"),
    ).toEqual([
      expect.objectContaining({
        severity: "info",
        documentId: "leaf",
        message:
          "Ground's pin is named GND: Vss is another Net here. If Vss is this Cell's ground, connect it to the ground marker",
      }),
    ]);
  });

  it("keeps node 0 in the one Cell a deck prints as its own cards", () => {
    // There is no outside to ask: the deck itself is the outside, and its
    // calls into children carry that 0 into their VSS pins.
    const project = createEmptyProject("vss-sim", "VSS sim", "main");
    project.documents = [cellWithGround()];
    const analysis = analyzeDesignNetlist(project, {
      format: "spice",
      rootAsTopLevel: true,
    });
    const cell = analysis.ir?.cells[0];
    expect(cell?.ports.map((port) => port.name)).toEqual(["VDD", "OUT"]);
    expect(cell?.instances[0]?.nodes.map((node) => node.netName)).toEqual([
      "OUT",
      "VDD",
      "0",
      "0",
    ]);
  });
});

describe("netlist extractability", () => {
  function oneTransistor(connected: { body: boolean }) {
    const project = createEmptyProject("extractable", "Extractable", "main");
    const document = project.documents[0]!;
    document.instances.push({
      id: "M1",
      symbolId: "nmos",
      reference: "M1",
      netlist: {
        binding: { kind: "model", deviceClass: "mos", name: "nmos_model" },
        parameters: { w: "1u", l: "150n" },
      },
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    });
    document.nets.push(
      {
        id: "net-top",
        terminals: [
          { instanceId: "M1", pinName: "G" },
          { instanceId: "M1", pinName: "D" },
        ],
      },
      {
        id: "net-bottom",
        terminals: [
          { instanceId: "M1", pinName: "S" },
          ...(connected.body
            ? [{ instanceId: "M1", pinName: "B" as const }]
            : []),
        ],
      },
    );
    return project;
  }

  it("warns when a model card names a reviewed SKY130 subcircuit, and still exports it (#1249)", () => {
    const project = oneTransistor({ body: true });
    const instance = project.documents[0]!.instances[0]!;
    instance.netlist = {
      binding: {
        kind: "model",
        deviceClass: "mos",
        name: "sky130_fd_pr__nfet_01v8",
      },
      parameters: { w: "1u", l: "150n" },
    };
    const findings = (source: typeof project) =>
      analyzeDesignNetlist(source).diagnostics.filter(
        (item) => item.code !== "GENERATED_NET_NAME",
      );
    expect(findings(project)).toEqual([
      expect.objectContaining({
        code: "REVIEWED_DEVICE_AS_MODEL_CARD",
        severity: "warning",
        objectIds: ["M1"],
        message: expect.stringContaining("call it as XM1"),
      }),
    ]);
    // Older drawings keep exporting exactly as they did.
    expect(designExtractsNetlist(project)).toBe(true);
    // A model of the author's own raises nothing.
    expect(findings(oneTransistor({ body: true }))).toEqual([]);
  });

  it("warns when a diode's model card names a SKY130 diode, which its library defines as a subcircuit", () => {
    // Gallery drawings placed SKY130's diode as `D1 a c <name>`; the
    // continuous library defines it as `.subckt <name> a c`, so ngspice stops
    // with "could not find a valid modelname" while the export said ready.
    const project = createEmptyProject("diode", "Diode");
    const document = project.documents[0]!;
    document.instances.push({
      id: "D1",
      symbolId: "diode",
      reference: "D1",
      netlist: {
        binding: {
          kind: "model",
          deviceClass: "diode",
          name: "sky130_fd_pr__diode_pw2nd_05v5",
        },
        parameters: {},
      },
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    });
    document.nets.push(
      { id: "net-a", terminals: [{ instanceId: "D1", pinName: "A" }] },
      { id: "net-k", terminals: [{ instanceId: "D1", pinName: "K" }] },
    );
    expect(
      analyzeDesignNetlist(project).diagnostics.filter(
        (item) => item.code !== "GENERATED_NET_NAME",
      ),
    ).toEqual([
      expect.objectContaining({
        code: "REVIEWED_DEVICE_AS_MODEL_CARD",
        severity: "warning",
        objectIds: ["D1"],
        message: expect.stringContaining(
          "Choose the model again in Properties to call it as XD1",
        ),
      }),
    ]);
    // A diode model of the author's own raises nothing.
    document.instances[0]!.netlist!.binding = {
      kind: "model",
      deviceClass: "diode",
      name: "dmine",
    };
    expect(
      analyzeDesignNetlist(project).diagnostics.filter(
        (item) => item.code !== "GENERATED_NET_NAME",
      ),
    ).toEqual([]);
  });

  it("blocks a drawing whose process fields are missing, or whose netlist record is absent", () => {
    // Older Projects, imports and Agent-authored instances reach the exporter
    // with no netlist object at all. It binds nothing and sets no parameter,
    // exactly what an empty record says, and the Project is left as it was.
    for (const absent of [false, true]) {
      const project = oneTransistor({ body: true });
      const instance = project.documents[0]!.instances[0]!;
      if (absent) delete (instance as { netlist?: unknown }).netlist;
      else instance.netlist = { parameters: {} };
      const errors = createDesignNetlistExport(project, {
        format: "spice",
      }).diagnostics.filter((item) => item.severity === "error");
      expect(errors.map((item) => item.code).sort()).toEqual([
        "MISSING_MODEL_TARGET",
        "MISSING_REQUIRED_PARAMETER",
        "MISSING_REQUIRED_PARAMETER",
      ]);
      expect(designExtractsNetlist(project)).toBe(false);
      expect(
        errors.filter((item) => item.code === "MISSING_REQUIRED_PARAMETER"),
      ).toEqual(
        expect.arrayContaining(
          ["w", "l"].map((parameter) =>
            expect.objectContaining({
              parameter,
              primary: expect.objectContaining({
                kind: "instance",
                objectId: "M1",
              }),
            }),
          ),
        ),
      );
      if (absent) expect(instance.netlist).toBeUndefined();
    }
  });

  it("writes the fourth node from the supply the author drew", () => {
    // The body follows the ground marker on the page with nothing configured
    // per Cell, so the netlist has a fourth node and the drawing needs no
    // visit to a settings panel.
    const project = oneTransistor({ body: false });
    const document = project.documents[0]!;
    document.instances.push({
      id: "GND1",
      symbolId: "ground",
      placement: { position: { x: 0, y: 40 }, rotation: 0, mirror: "none" },
    });
    document.nets[1]!.terminals.push({ instanceId: "GND1", pinName: "0" });
    expect(document.mosBulkDefaults).toBeUndefined();
    expect(designExtractsNetlist(project)).toBe(true);
    const result = createDesignNetlistExport(project, { format: "spice" });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    // Drain, gate, source, body: source and body are both the ground node,
    // which this Cell states as its own pin.
    expect(result.file.text).toMatch(/M1 \S+ \S+ VSS VSS /u);
  });

  it("writes a stranded body on the supply, not on the Net it was left on", () => {
    // The shape a paste leaves: the body carries a binding to a Net nothing
    // else reaches. Printed as it stands, that node appears once in the whole
    // file and the pair is asymmetric — one body on ground, one on nothing.
    const project = oneTransistor({ body: false });
    const document = project.documents[0]!;
    document.instances.push({
      id: "GND1",
      symbolId: "ground",
      placement: { position: { x: 0, y: 40 }, rotation: 0, mirror: "none" },
    });
    document.nets[1]!.terminals.push({ instanceId: "GND1", pinName: "0" });
    document.nets.push({
      id: "net-residue",
      terminals: [{ instanceId: "M1", pinName: "B" }],
    });
    document.instances[0] = {
      ...document.instances[0]!,
      mosBulkBinding: { origin: "cell-default", netId: "net-residue" },
    };

    const result = createDesignNetlistExport(project, { format: "spice" });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    // Drain, gate, source, body: source and body both on the ground node,
    // which the Cell states as its own pin.
    expect(result.file.text).toMatch(/M1 \S+ \S+ VSS VSS /u);
    expect(unfinishedDrawingDiagnostics(result.diagnostics)).toEqual([]);
    expect(designExtractsNetlist(project)).toBe(true);
  });

  it("gives the same answer as the export the editor performs", () => {
    // A body on no Net is not a process choice: SPICE has no fourth node to
    // write, and no export option supplies one.
    for (const body of [true, false]) {
      const project = oneTransistor({ body });
      const result = createDesignNetlistExport(project, { format: "spice" });
      expect(designExtractsNetlist(project)).toBe(body);
      expect(designExtractsNetlist(project)).toBe(
        result.status === "ready" &&
          unfinishedDrawingDiagnostics(result.diagnostics).length === 0,
      );
    }
  });

  /** One resistor from the transistor's drain to wherever `tail` says. */
  function withStub(tail: { dangling?: true; noConnect?: true; named?: true }) {
    const project = oneTransistor({ body: true });
    const document = project.documents[0]!;
    document.instances.push({
      id: "R1",
      symbolId: "resistor",
      reference: "R1",
      netlist: {
        binding: { kind: "primitive", deviceClass: "resistor" },
        parameters: { value: "10k" },
      },
      placement: { position: { x: 40, y: 0 }, rotation: 0, mirror: "none" },
    });
    document.nets[0]!.terminals.push({ instanceId: "R1", pinName: "1" });
    if (tail.noConnect) {
      document.noConnects.push({
        id: "nc-1",
        endpoint: { kind: "terminal", instanceId: "R1", pinName: "2" },
      });
      return project;
    }
    document.nets.push({
      id: "net-stub",
      terminals: [{ instanceId: "R1", pinName: "2" }],
    });
    if (tail.named) {
      document.connectivityEvidence.push({
        id: "net-stub-name",
        kind: "net-name-hint",
        netId: "net-stub",
        sourceName: "VPROBE",
        origin: "spice-import",
      });
    }
    return project;
  }

  it("refuses a drawing whose wire was never finished", () => {
    // The printed card would name this node once and nothing else in the file
    // would ever reach it. It is a wire nobody drew.
    const project = withStub({ dangling: true });
    const result = createDesignNetlistExport(project, { format: "spice" });
    // The printer still says what the drawing says — the refusal is the
    // caller's, so a preview of work in progress stays possible.
    expect(result.status).toBe("ready");
    expect(
      unfinishedDrawingDiagnostics(result.diagnostics).map(
        (item) => item.message,
      ),
    ).toEqual([
      "Net net1 is a dead end: only R1.2 reaches it. Connect it, or mark that pin NoConnect",
    ]);
    expect(designExtractsNetlist(project)).toBe(false);
  });

  it("takes an explicit NoConnect as the author's own answer", () => {
    const project = withStub({ noConnect: true });
    const result = createDesignNetlistExport(project, { format: "spice" });
    expect(unfinishedDrawingDiagnostics(result.diagnostics)).toEqual([]);
    expect(designExtractsNetlist(project)).toBe(true);
  });

  it("leaves a node somebody named alone", () => {
    // A named node is a declared signal — a probe point, an imported node —
    // not leftover geometry, so its single pin is nobody's mistake to guess.
    const project = withStub({ named: true });
    const result = createDesignNetlistExport(project, { format: "spice" });
    expect(unfinishedDrawingDiagnostics(result.diagnostics)).toEqual([]);
    expect(designExtractsNetlist(project)).toBe(true);
  });

  it("refuses an empty or port-only drawing with no devices in the top Cell (#2644)", () => {
    const empty = createEmptyProject("empty", "Empty");
    expect(createDesignNetlistExport(empty, { format: "spice" }).status).toBe(
      "ready",
    );
    expect(designExtractsNetlist(empty)).toBe(false);

    const portOnly = createEmptyProject("port-only", "PortOnly");
    const doc = portOnly.documents[0]!;
    doc.instances.push({
      id: "P1",
      symbolId: "port",
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
    });
    doc.nets.push({
      id: "net-in",
      terminals: [{ instanceId: "P1", pinName: "P" }],
    });
    doc.netlist = {
      name: "PortOnly",
      formalParameters: [],
      terminals: [
        {
          id: "term-in",
          name: "IN",
          netId: "net-in",
          direction: "input",
          interfaceInstanceIds: ["P1"],
        },
      ],
    };
    expect(designExtractsNetlist(portOnly)).toBe(false);
  });

  it("refuses a drawing whose reachable child subcircuit Cell has no extracted devices", () => {
    const project = createEmptyProject("empty-child", "Top");
    const top = project.documents[0]!;
    const child = createEmptyDocument("doc-child", "BlackBox");
    child.instances.push(
      {
        id: "CP1",
        symbolId: "port",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
      },
      {
        id: "CP2",
        symbolId: "port",
        placement: {
          position: { x: 80, y: 0 },
          rotation: 0,
          mirror: "none",
        },
      },
    );
    child.nets.push(
      { id: "cnet-a", terminals: [{ instanceId: "CP1", pinName: "P" }] },
      { id: "cnet-b", terminals: [{ instanceId: "CP2", pinName: "P" }] },
    );
    child.netlist = {
      name: "BlackBox",
      formalParameters: [],
      terminals: [
        {
          id: "cterm-a",
          name: "A",
          netId: "cnet-a",
          direction: "inout",
          interfaceInstanceIds: ["CP1"],
        },
        {
          id: "cterm-b",
          name: "B",
          netId: "cnet-b",
          direction: "inout",
          interfaceInstanceIds: ["CP2"],
        },
      ],
    };
    project.documents.push(child);
    top.instances.push(
      {
        id: "P1",
        symbolId: "port",
        placement: { position: { x: -100, y: 0 }, rotation: 0, mirror: "none" },
      },
      {
        id: "P2",
        symbolId: "port",
        placement: { position: { x: 100, y: 0 }, rotation: 0, mirror: "none" },
      },
      {
        id: "X1",
        symbolId: "cell-symbol",
        reference: "X1",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
        netlist: {
          binding: { kind: "subcircuit", childDocumentId: "doc-child" },
          parameters: {},
        },
      },
    );
    top.nets.push(
      {
        id: "tnet-a",
        terminals: [
          { instanceId: "P1", pinName: "P" },
          { instanceId: "X1", pinName: "A" },
        ],
      },
      {
        id: "tnet-b",
        terminals: [
          { instanceId: "P2", pinName: "P" },
          { instanceId: "X1", pinName: "B" },
        ],
      },
    );
    top.netlist = {
      name: "Top",
      formalParameters: [],
      terminals: [
        {
          id: "tterm-a",
          name: "IN",
          netId: "tnet-a",
          direction: "input",
          interfaceInstanceIds: ["P1"],
        },
        {
          id: "tterm-b",
          name: "OUT",
          netId: "tnet-b",
          direction: "output",
          interfaceInstanceIds: ["P2"],
        },
      ],
    };

    expect(createDesignNetlistExport(project, { format: "spice" }).status).toBe(
      "ready",
    );
    expect(designExtractsNetlist(project)).toBe(false);

    // Populating the referenced child Cell with a real device restores the mark.
    child.instances.push({
      id: "R1",
      symbolId: "resistor",
      reference: "R1",
      placement: { position: { x: 40, y: 0 }, rotation: 0, mirror: "none" },
      netlist: { parameters: { value: "1k" } },
    });
    child.nets[0]!.terminals.push({ instanceId: "R1", pinName: "1" });
    child.nets[1]!.terminals.push({ instanceId: "R1", pinName: "2" });
    expect(designExtractsNetlist(project)).toBe(true);
  });
});
