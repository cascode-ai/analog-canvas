import { describe, expect, it } from "vitest";

import {
  createEmptyProject,
  type CircuitProject,
  type SchematicDocument,
} from "@icm/model";
import {
  subcircuitDescriptor,
  builtInModelContract,
  builtInSubcircuitDescriptors,
} from "@icm/devices";

import { createDesignNetlistExport } from "./export.js";
import { addOwnSubcircuit } from "./own-subcircuit.test-support.js";

const inverterNets = [
  ["A", "in_node"],
  ["Y", "out_node"],
] as const;

const differentialNets = [
  ["IN+", "plus_node"],
  ["IN-", "minus_node"],
  ["OUT+", "positive_out"],
  ["OUT-", "negative_out"],
] as const;

function analogBlockProject(
  symbols: readonly string[],
  connections: readonly (readonly [string, string])[],
  authored = true,
): CircuitProject {
  const project = createEmptyProject("analog-blocks", "Analog Blocks", "dut");
  const document = project.documents[0]!;
  document.netlist!.name = "dut";
  // These are authored interfaces, not ports synthesized by the exporter.
  for (const name of ["VDD", "VSS"]) {
    document.instances.push({ id: name, symbolId: "port", placement: null });
    document.nets.push({
      id: name,
      terminals: [{ instanceId: name, pinName: "P" }],
    });
    document.netlist!.terminals.push({
      id: `terminal-${name}`,
      name,
      netId: name,
      direction: "inout",
      interfaceInstanceIds: [name],
    });
  }
  for (const [instanceIndex, symbolId] of symbols.entries()) {
    const instanceId = `block-${instanceIndex + 1}`;
    document.instances.push({
      id: instanceId,
      symbolId,
      placement: null,
      ...(authored
        ? {
            reference: `X${instanceIndex + 1}`,
            netlist: {
              binding: {
                kind: "unresolved-subcircuit" as const,
                name: subcircuitDescriptor(symbolId)!.target,
              },
              parameters: {},
            },
          }
        : {}),
    });
    for (const [pinName, sourceName] of connections) {
      const netId = `${instanceId}-${pinName}`;
      document.nets.push({
        id: netId,
        terminals: [{ instanceId, pinName }],
      });
      document.connectivityEvidence.push({
        id: `${netId}-hint`,
        kind: "net-name-hint",
        netId,
        sourceName: `${sourceName}${instanceIndex || ""}`,
        origin: "spice-import",
      });
    }
  }
  return project;
}

describe("built-in Analog Block subcircuits", () => {
  it("honors an explicit external master on an amplifier Symbol", () => {
    const project = analogBlockProject(
      ["opamp"],
      [
        ["IN+", "plus"],
        ["IN-", "minus"],
        ["OUT", "out"],
      ],
    );
    project.externalSubcircuitDefinitions.push({
      id: "custom",
      name: "custom_amp",
      interfaceStatus: "declared",
      terminals: ["IN+", "IN-", "OUT"].map((name, i) => ({
        id: `p${i}`,
        name,
        direction: "passive" as const,
      })),
      formalParameters: [{ name: "custom_gain", defaultValue: "1" }],
      implementation: {
        kind: "source",
        sourceId: "custom-source",
        entry: "custom_amp",
      },
    });
    project.modelSources = [
      {
        id: "custom-source",
        language: "spice",
        revision: 1,
        entry: "custom.spice",
        dependencies: [],
        files: [
          {
            path: "custom.spice",
            text: ".subckt custom_amp IN+ IN- OUT params: custom_gain=1\nE1 OUT 0 IN+ IN- {custom_gain}\n.ends custom_amp\n",
          },
        ],
      },
    ];
    const instance = project.documents[0]!.instances.find(
      (i) => i.id === "block-1",
    )!;
    instance.netlist = {
      binding: { kind: "external-subcircuit", definitionId: "custom" },
      parameters: { custom_gain: "{g}" },
    };
    const result = createDesignNetlistExport(project);
    expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(
      "X1 plus minus out custom_amp custom_gain={g}",
    );
    expect(result.file.text).not.toContain(".subckt opamp ");
    expect(result.file.text).toContain(project.modelSources[0]!.files[0]!.text);
  });
  it("exports a logic gate with its generated ideal body", () => {
    // Issue #1255 asked for a body or a blocking diagnostic; a placed gate
    // now gets the body, so nobody has to draw its transistors.
    const project = analogBlockProject(
      ["nand-gate", "nand-gate"],
      [
        ["VDD", "vdd"],
        ["VSS", "vss"],
        ["A", "a"],
        ["B", "b"],
        ["Y", "y"],
      ],
    );
    const result = createDesignNetlistExport(project);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    const text = result.file.text;
    expect(
      text.split(".subckt nand_gate VDD VSS A B Y params: vt=10m td=10p"),
    ).toHaveLength(2);
    expect(text).toMatch(/^X1 \S+ \S+ a b y nand_gate$/mu);
    expect(text).toMatch(/^X2 \S+ \S+ a1 b1 y1 nand_gate$/mu);
    expect(result.externalMasterCount).toBe(0);

    // Both backends now include the same combinational recipe once.
    const spectre = createDesignNetlistExport(project, { format: "spectre" });
    expect(spectre.status).toBe("ready");
    if (spectre.status !== "ready") return;
    expect(
      spectre.file.text.split("subckt nand_gate (VDD VSS A B Y)"),
    ).toHaveLength(2);
    expect(spectre.file.text).toContain("Cd (ndl VSS) capacitor c=td/1000");
    expect(spectre.file.text).toMatch(/^X1 \(.*\) nand_gate$/mu);
    expect(spectre.diagnostics).toEqual([]);
    expect(spectre.externalMasterCount).toBe(0);
  });

  it.each(
    builtInSubcircuitDescriptors.filter(
      (d) => builtInModelContract(d.target)?.family === "logic",
    ),
  )(
    "honors Spectre model capability for $symbolId without changing its interface",
    (descriptor) => {
      const connections = descriptor.ports.flatMap((p) =>
        p.pinName ? [[p.pinName, p.name.toLowerCase()] as const] : [],
      );
      const project = analogBlockProject([descriptor.symbolId], connections);
      const before = structuredClone(project);
      const result = createDesignNetlistExport(project, { format: "spectre" });
      expect(result.status, JSON.stringify(result.diagnostics)).toBe("ready");
      if (result.status !== "ready") return;
      const included =
        builtInModelContract(descriptor.target)!.backends.spectre ===
        "included";
      expect(result.file.text.includes(`subckt ${descriptor.target} (`)).toBe(
        included,
      );
      expect(
        result.diagnostics.some((d) => d.code === "SPECTRE_MODEL_NOT_INCLUDED"),
      ).toBe(!included);
      expect(result.file.text).not.toMatch(/V=\{|\.subckt/u);
      expect(project).toEqual(before);
    },
  );

  describe("comparator models", () => {
    const comparatorPins = [
      ["IN+", "plus"],
      ["IN-", "minus"],
      ["OUT", "out"],
    ] as const;

    it("blocks an older comparator with no model instead of calling an undefined subcircuit", () => {
      // Issue #1255: an unbound comparator exported `X1 … comparator` as ready.
      const result = createDesignNetlistExport(
        analogBlockProject(["comparator"], comparatorPins, false),
      );
      expect(result.status).toBe("blocked");
      expect(result.diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "UNDEFINED_SUBCIRCUIT_TARGET",
            message: expect.stringContaining(
              "Replace it from the Library (a placed comparator uses the built-in ideal comparator)",
            ),
          }),
        ]),
      );
    });

    it("reaches an older comparator's Project comparator by the signs of its port names, never by position (#1928, #2350)", () => {
      const project = analogBlockProject(["comparator"], comparatorPins, false);
      addOwnSubcircuit(project, "comparator", [
        "VDD",
        "VSS",
        "VIN",
        "VIP",
        "VOUT",
      ]);
      const ready = createDesignNetlistExport(project);
      if (ready.status !== "ready")
        throw new Error(JSON.stringify(ready.diagnostics));
      // VIN is IN- (minus) and VIP IN+ (plus), in the definition's order.
      expect(ready.file.text).toMatch(
        /^X\S* VDD VSS minus plus out comparator$/mu,
      );
    });

    it("refuses an older comparator's Project comparator whose ports are not its pins, not reaching it by position (#1928)", () => {
      const project = analogBlockProject(["comparator"], comparatorPins, false);
      addOwnSubcircuit(project, "comparator", ["VDD", "VSS", "A", "B", "Y"]);
      const result = createDesignNetlistExport(project);
      expect(result.status).toBe("blocked");
      expect(
        result.diagnostics.find((d) => d.code === "GATE_CELL_PIN_MISMATCH")
          ?.message,
      ).toContain(
        "External subcircuit comparator does not fit the comparator: it has no Pins IN+, IN- and OUT",
      );
      expect(
        result.diagnostics.filter(
          (d) => d.code === "UNDEFINED_SUBCIRCUIT_TARGET",
        ),
      ).toEqual([]);
    });
  });

  it.each([
    {
      symbolId: "voltage-amplifier",
      connections: [
        ["IN", "input"],
        ["OUT", "output"],
      ],
      name: "voltage_amplifier",
      parameter: "gain=1",
      body: "ECORE VOUT 0 VIN 0 {gain}",
    },
    {
      symbolId: "transconductance",
      connections: [
        ["A", "input"],
        ["Y", "output"],
      ],
      name: "transconductance",
      parameter: "gm=1m",
      body: "GCORE 0 VOUT VIN 0 {gm}",
    },
    {
      symbolId: "differential-transconductance",
      connections: [
        ["IN+", "plus"],
        ["IN-", "minus"],
        ["OUT", "output"],
      ],
      name: "differential_transconductance",
      parameter: "gm=1m",
      body: "GCORE 0 VOUT VIP VIN {gm}",
    },
  ])("defines one native E/G-source master for $symbolId", (entry) => {
    const result = createDesignNetlistExport(
      analogBlockProject(
        [entry.symbolId],
        entry.connections as [string, string][],
      ),
    );
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(`.subckt ${entry.name} `);
    expect(result.file.text).toContain(`params: ${entry.parameter}`);
    expect(result.file.text).toContain(entry.body);
    expect(result.externalMasterCount).toBe(0);
  });

  it.each(["user_amp", "toString"])(
    "keeps a retargeted opamp on the user's external %s subcircuit",
    (target) => {
      const project = analogBlockProject(
        ["opamp"],
        [
          ["IN+", "plus"],
          ["IN-", "minus"],
          ["OUT", "out"],
        ],
      );
      project.documents[0]!.instances.find(
        (item) => item.id === "block-1",
      )!.netlist!.binding = {
        kind: "unresolved-subcircuit",
        name: target,
      };
      const result = createDesignNetlistExport(project);
      expect(result.status).toBe("ready");
      if (result.status !== "ready") return;
      expect(result.file.text).toContain(` ${target}`);
      expect(result.file.text).not.toContain(".subckt opamp ");
      expect(result.externalMasterCount).toBe(1);
    },
  );

  it("limits an ideal op-amp to its drawn supplies, and to ±5 V without them (#1463)", () => {
    const opamp = (
      parameters: Record<string, string>,
      powered = true,
      format: "spice" | "spectre" = "spice",
    ) => {
      const project = analogBlockProject(
        ["opamp"],
        [
          ["IN+", "plus"],
          ["IN-", "minus"],
          ["OUT", "out"],
        ],
      );
      const document = project.documents[0]!;
      Object.assign(
        document.instances.find((item) => item.id === "block-1")!.netlist!
          .parameters,
        parameters,
      );
      if (!powered) {
        // A textbook figure: no positive supply drawn.
        document.instances = document.instances.filter((i) => i.id !== "VDD");
        document.nets = document.nets.filter((net) => net.id !== "VDD");
        document.netlist!.terminals = document.netlist!.terminals.filter(
          (terminal) => terminal.netId !== "VDD",
        );
      }
      return createDesignNetlistExport(project, { format });
    };
    const text = (result: ReturnType<typeof opamp>) =>
      result.status === "ready" ? result.file.text : "";

    // Drawn VDD: both limits read the op-amp's own supplies.
    const powered = text(opamp({}));
    expect(powered).toContain("X1 VDD VSS plus minus out icm_opamp_vdd_vss\n");
    expect(powered).toContain(
      ".subckt icm_opamp_vdd_vss VDD VSS VIP VIN VOUT params: gain=1e6",
    );
    expect(powered).toContain("Blin nlin 0 V={gain*(V(VIP)-V(VIN))}");
    expect(powered).toContain(
      "Bcore VOUT 0 V={0.5*(V(VDD)+(0.5*(V(VSS)+V(nlin)",
    );
    expect(powered).not.toContain("vhigh");

    // No supply drawn: the Cell gains a default VDD pin and keeps the ±5 V numeric body (#1463, #2805).
    const unpowered = text(opamp({}, false));
    expect(unpowered).toContain("X1 VDD VSS plus minus out opamp\n");
    expect(unpowered).toContain(
      ".subckt opamp VDD VSS VIP VIN VOUT params: gain=1e6 vhigh=5 vlow=-5",
    );
    expect(unpowered).toContain(
      "Bcore VOUT 0 V={0.5*(vhigh+(0.5*(vlow+V(nlin)",
    );

    // A raw gain override passes through the call.
    expect(text(opamp({ gain: "2e3" }))).toContain(
      "X1 VDD VSS plus minus out icm_opamp_vdd_vss gain=2e3",
    );
    // Typed levels win over the supplies; a supply limit may be any case.
    expect(text(opamp({ vhigh: "12", vlow: "-12" }))).toContain(
      "X1 VDD VSS plus minus out opamp vhigh=12 vlow=-12",
    );
    expect(text(opamp({ vhigh: "vdd", vlow: "0.2" }))).toContain(
      "X1 VDD VSS plus minus out icm_opamp_vdd vlow=0.2",
    );
    expect(text(opamp({ vhigh: "3" }))).toContain(
      "X1 VDD VSS plus minus out icm_opamp_vss vhigh=3",
    );
    // Without a drawn supply, a level below the default high limit still fits.
    expect(text(opamp({ vlow: "-1" }, false))).toContain(
      "X1 VDD VSS plus minus out opamp vlow=-1",
    );

    for (const [parameters, powered, message] of [
      [{ vhigh: "rail" }, true, "requires vhigh to be a number or VDD"],
      [{ vlow: "VDD" }, true, "requires vlow to be a number or VSS"],
      [{ vhigh: "1", vlow: "2" }, true, "high limit, 1 V, must be above"],
      [
        { vlow: "6" },
        false,
        "high limit, 5 V, must be above its low limit, 6 V",
      ],
    ] as const) {
      const refused = opamp(parameters, powered);
      expect(refused.status).toBe("blocked");
      expect(refused.diagnostics).toContainEqual(
        expect.objectContaining({
          code: "INVALID_IDEAL_OPAMP_LIMIT",
          message: expect.stringContaining(message),
        }),
      );
    }

    // Spectre prints the same equations as behavioral sources.
    const spectre = text(opamp({}, true, "spectre"));
    expect(spectre).toContain(
      "subckt icm_opamp_vdd_vss (VDD VSS VIP VIN VOUT)",
    );
    expect(spectre).toContain("Blin (nlin 0) bsource v=gain*(v(VIP)-v(VIN))");
  });

  it("powers an op-amp only from a supply the author drew or chose (#1463)", () => {
    const opampWith = (change: (document: SchematicDocument) => void) => {
      const project = analogBlockProject(
        ["opamp"],
        [
          ["IN+", "plus"],
          ["IN-", "minus"],
          ["OUT", "out"],
        ],
      );
      change(project.documents[0]!);
      return createDesignNetlistExport(project);
    };
    // No VDD drawn, but an inverter's body takes the default VDD Pin: the
    // op-amp stays on its ±5 V levels.
    const defaulted = opampWith((document) => {
      document.instances = document.instances.filter((i) => i.id !== "VDD");
      document.nets = document.nets.filter((net) => net.id !== "VDD");
      document.netlist!.terminals = document.netlist!.terminals.filter(
        (terminal) => terminal.netId !== "VDD",
      );
      document.instances.push({
        id: "inverter",
        reference: "X9",
        symbolId: "inverter",
        placement: null,
      });
      for (const pinName of ["A", "Y"])
        document.nets.push({
          id: `inverter-${pinName}`,
          terminals: [{ instanceId: "inverter", pinName }],
        });
    });
    expect(
      defaulted.status,
      JSON.stringify(
        defaulted.diagnostics.filter((d) => d.severity === "error"),
      ),
    ).toBe("ready");
    if (defaulted.status === "ready") {
      expect(defaulted.file.text).toMatch(/^X1 VDD VSS \S+ \S+ \S+ opamp$/mu);
      expect(defaulted.file.text).not.toContain("icm_opamp");
    }
    // A negative rail (VEE) on a supply marker beside VDD and mid-rail ground
    // is the op-amp's VSS, not a competing positive supply.
    const splitSupply = opampWith((document) => {
      document.instances = document.instances.filter((i) => i.id !== "VSS");
      document.nets = document.nets.filter((net) => net.id !== "VSS");
      if (document.netlist) {
        document.netlist.terminals = document.netlist.terminals.filter(
          (terminal) => terminal.netId !== "VSS",
        );
      }
      document.instances.push(
        { id: "GND", symbolId: "ground", placement: null },
        { id: "VEE", symbolId: "vdd-port", placement: null },
      );
      document.nets.push(
        { id: "net-gnd", terminals: [{ instanceId: "GND", pinName: "0" }] },
        { id: "net-vee", terminals: [{ instanceId: "VEE", pinName: "P" }] },
      );
      document.connectivityEvidence.push({
        id: "vee-claim",
        kind: "name-claim",
        netId: "net-vee",
        name: "VEE",
        scope: "global",
        powerDomain: "vdd",
        owner: { kind: "power-marker", objectId: "VEE" },
      });
    });
    expect(splitSupply.status).toBe("ready");
    if (splitSupply.status === "ready")
      expect(splitSupply.file.text).toContain(
        "X1 VDD VEE plus minus out icm_opamp_vdd_vss\n",
      );

    // Two positive supplies drawn: blocks until the author chooses one (#2805).
    const addVdda = (document: SchematicDocument) => {
      document.instances.push({
        id: "VDDA",
        symbolId: "vdd-port",
        placement: null,
      });
      document.nets.push({
        id: "net-vdda",
        terminals: [{ instanceId: "VDDA", pinName: "P" }],
      });
      document.connectivityEvidence.push({
        id: "vdda-claim",
        kind: "name-claim",
        netId: "net-vdda",
        name: "VDDA",
        scope: "global",
        powerDomain: "vdd",
        owner: { kind: "power-marker", objectId: "VDDA" },
      });
    };
    const competing = opampWith(addVdda);
    expect(competing.status).toBe("blocked");
    expect(
      competing.diagnostics.filter((d) => d.code === "MISSING_BLOCK_SUPPLY"),
    ).toHaveLength(1);
    const chosenPositive = opampWith((document) => {
      addVdda(document);
      const vdda = document.nets.find((net) => net.id === "net-vdda");
      vdda?.terminals.push({ instanceId: "block-1", pinName: "VDD" });
    });
    expect(chosenPositive.status).toBe("ready");
    if (chosenPositive.status === "ready")
      expect(chosenPositive.file.text).toContain(
        "X1 VDDA VSS plus minus out icm_opamp_vdd_vss\n",
      );

    // Two candidates for VSS: blocks until the author chooses one (#2805).
    const grounds = opampWith((document) => {
      document.instances.push({
        id: "GND2",
        symbolId: "ground",
        placement: null,
      });
      document.nets.push({
        id: "net-gnd2",
        terminals: [{ instanceId: "GND2", pinName: "0" }],
      });
    });
    expect(grounds.status).toBe("blocked");
    expect(
      grounds.diagnostics.filter((d) => d.code === "MISSING_BLOCK_SUPPLY"),
    ).toHaveLength(1);
    const chosenGround = opampWith((document) => {
      document.instances.push({
        id: "GND2",
        symbolId: "ground",
        placement: null,
      });
      document.nets.push({
        id: "net-gnd2",
        terminals: [{ instanceId: "GND2", pinName: "0" }],
      });
      const vss = document.nets.find((net) => net.id === "VSS");
      vss?.terminals.push({ instanceId: "block-1", pinName: "VSS" });
    });
    expect(chosenGround.status).toBe("ready");
    if (chosenGround.status === "ready")
      expect(chosenGround.file.text).toContain(
        "X1 VDD VSS plus minus out icm_opamp_vdd_vss\n",
      );
  });

  it("models optional gbw dominant pole and rout series resistance without changing default op-amps (#2615)", () => {
    const makeOpamp = (parameters: Record<string, string>) => {
      const project = analogBlockProject(
        ["opamp"],
        [
          ["IN+", "plus"],
          ["IN-", "minus"],
          ["OUT", "out"],
        ],
      );
      const instance = project.documents[0]!.instances.find(
        (i) => i.id === "block-1",
      )!;
      instance.netlist!.parameters = parameters;
      return project;
    };

    const gbwSpice = createDesignNetlistExport(makeOpamp({ gbw: "10Meg" }), {
      format: "spice",
      portCase: "upper",
    });
    expect(gbwSpice.status).toBe("ready");
    if (gbwSpice.status !== "ready") return;
    expect(gbwSpice.file.text).toContain(
      "X1 VDD VSS plus minus out icm_opamp_vdd_vss_gbw gbw=10Meg",
    );
    expect(gbwSpice.file.text).toContain(
      ".subckt icm_opamp_vdd_vss_gbw VDD VSS VIP VIN VOUT params: gain=1e6 gbw=1e7",
    );
    expect(gbwSpice.file.text).toContain("Rpole ngain nlin 1");
    expect(gbwSpice.file.text).toContain(
      "Cpole nlin 0 {gain/(6.283185307179586*gbw)}",
    );
    expect(gbwSpice.file.text).not.toContain("Rout ");

    const bothSpice = createDesignNetlistExport(
      makeOpamp({ gbw: "5Meg", rout: "150", vhigh: "3", vlow: "0" }),
      { format: "spice", portCase: "upper" },
    );
    expect(bothSpice.status).toBe("ready");
    if (bothSpice.status !== "ready") return;
    expect(bothSpice.file.text).toContain(
      "X1 VDD VSS plus minus out icm_opamp_gbw_rout gbw=5Meg rout=150 vhigh=3 vlow=0",
    );
    expect(bothSpice.file.text).toContain("Rout nclamp VOUT {rout}");

    const bothSpectre = createDesignNetlistExport(
      makeOpamp({ gbw: "5Meg", rout: "150" }),
      { format: "spectre", portCase: "upper" },
    );
    expect(bothSpectre.status).toBe("ready");
    if (bothSpectre.status !== "ready") return;
    expect(bothSpectre.file.text).toContain(
      "subckt icm_opamp_vdd_vss_gbw_rout (VDD VSS VIP VIN VOUT)",
    );
    expect(bothSpectre.file.text).toContain("Rpole (ngain nlin) resistor r=1");
    expect(bothSpectre.file.text).toContain(
      "Cpole (nlin 0) capacitor c=gain/(6.283185307179586*gbw)",
    );
    expect(bothSpectre.file.text).toContain(
      "Rout (nclamp VOUT) resistor r=rout",
    );

    const invalid = createDesignNetlistExport(
      makeOpamp({ gbw: "0", rout: "-10" }),
      { format: "spice", portCase: "upper" },
    );
    expect(invalid.status).toBe("blocked");
    expect(
      invalid.diagnostics.filter(
        (d) => d.code === "INVALID_IDEAL_OPAMP_PARAMETER",
      ),
    ).toHaveLength(2);
  });

  for (const family of ["opamp", "opamp-differential"])
    for (const state of [
      "",
      "-lettered",
      "-inputs-swapped",
      "-lettered-inputs-swapped",
      ...(family === "opamp-differential"
        ? [
            "-crossed",
            "-crossed-lettered",
            "-crossed-inputs-swapped",
            "-crossed-lettered-inputs-swapped",
          ]
        : []),
    ])
      it.each(["spice"] as const)(
        `exports ${family}-wide${state} identically to compact in %s`,
        (format) => {
          const compactId = `${family}${state}`;
          const wideId = `${family}-wide${state}`;
          const connections =
            family === "opamp"
              ? [...differentialNets.slice(0, 2), ["OUT", "output"] as const]
              : differentialNets;
          const compact = analogBlockProject([compactId], connections);
          const wide = analogBlockProject([wideId], connections);
          for (const project of [compact, wide]) {
            const block = project.documents[0]!.instances.find(
              (instance) => instance.id === "block-1",
            )!;
            block.netlist!.parameters = { gain: "100", bandwidth: "10Meg" };
            block.netlist!.binding = {
              kind: "unresolved-subcircuit",
              name: "user_amplifier",
            };
          }
          const original = createDesignNetlistExport(compact, { format });
          const result = createDesignNetlistExport(wide, { format });
          expect(original.status).toBe("ready");
          expect(result.status).toBe("ready");
          if (result.status !== "ready" || original.status !== "ready") return;
          expect(result.file.text).toBe(original.file.text);
          expect(subcircuitDescriptor(wideId)!.target).toBe(
            subcircuitDescriptor(compactId)!.target,
          );
          expect(subcircuitDescriptor(wideId)!.ports).toEqual(
            subcircuitDescriptor(compactId)!.ports,
          );
        },
      );

  it("uses explicit property-only supply bindings ahead of Auto", () => {
    const project = analogBlockProject(
      ["opamp-differential"],
      differentialNets,
    );
    const document = project.documents[0]!;
    const positive = document.nets.find((net) => net.id === "block-1-IN+")!;
    const negative = document.nets.find((net) => net.id === "block-1-IN-")!;
    positive.terminals.push({ instanceId: "block-1", pinName: "VDD" });
    negative.terminals.push({ instanceId: "block-1", pinName: "VSS" });

    for (const format of ["spice", "spectre"] as const) {
      const result = createDesignNetlistExport(project, { format });
      expect(result.status).toBe("ready");
      if (result.status !== "ready") continue;
      expect(result.file.text).toContain(
        format === "spice"
          ? "X1 plus_node minus_node plus_node minus_node positive_out negative_out opamp_differential"
          : "X1 (plus_node minus_node plus_node minus_node positive_out negative_out) opamp_differential",
      );
      expect(result.file.text).not.toContain(".global VDD VSS");
    }
  });
  it("follows the supplies the author drew rather than their spelling", () => {
    // Nobody names a Net "VSS" when they have drawn a ground symbol, and a
    // positive rail is as often called VDDA as VDD. The Block's declared
    // supply names its role, not the Net the author has to produce.
    const project = analogBlockProject(
      ["opamp-differential"],
      differentialNets,
    );
    const document = project.documents[0]!;
    document.netlist!.terminals = [];
    document.instances = document.instances.filter(
      (instance) => !["VDD", "VSS"].includes(instance.id),
    );
    document.nets = document.nets.filter(
      (net) => !["VDD", "VSS"].includes(net.id),
    );
    document.instances.push(
      { id: "GND1", symbolId: "ground", placement: null },
      { id: "VDD1", symbolId: "vdd-port", placement: null },
    );
    document.nets.push(
      { id: "net-gnd", terminals: [{ instanceId: "GND1", pinName: "0" }] },
      { id: "net-rail", terminals: [{ instanceId: "VDD1", pinName: "P" }] },
    );
    document.connectivityEvidence.push({
      id: "rail-claim",
      kind: "name-claim",
      netId: "net-rail",
      name: "VDDA",
      scope: "global",
      powerDomain: "vdd",
      owner: { kind: "power-marker", objectId: "VDD1" },
    });
    const before = structuredClone(project);

    const result = createDesignNetlistExport(project);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    // Declared order stays VDD, VSS, then the signals; the nodes are the ones
    // on the page.
    expect(result.file.text).toContain(
      "X1 VDDA VSS plus_node minus_node positive_out negative_out opamp_differential",
    );
    expect(project).toEqual(before);
  });

  it("defaults only the supply the author did not draw, never as a global", () => {
    // An inverter's body switches at V(VDD,VSS)/2: it needs both supplies.
    const project = analogBlockProject(["inverter"], inverterNets);
    const document = project.documents[0]!;
    document.netlist!.terminals = [];
    document.instances = document.instances.filter(
      (instance) => !["VDD", "VSS"].includes(instance.id),
    );
    document.nets = document.nets.filter(
      (net) => !["VDD", "VSS"].includes(net.id),
    );
    document.instances.push({
      id: "GND1",
      symbolId: "ground",
      placement: null,
    });
    document.nets.push({
      id: "net-gnd",
      terminals: [{ instanceId: "GND1", pinName: "0" }],
    });

    const result = createDesignNetlistExport(project);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(".subckt dut VDD VSS\n");
    expect(result.file.text).toContain("X1 VDD VSS in_node out_node inverter");
    expect(result.file.text).not.toMatch(/\.global/u);
  });

  it("does not mistake a same-named signal for the supply", () => {
    // An inverter's body switches at V(VDD,VSS)/2: it needs both supplies.
    const project = analogBlockProject(["inverter"], inverterNets);
    const document = project.documents[0]!;
    document.netlist!.terminals = [];
    document.instances = document.instances.filter(
      (instance) => !["VDD", "VSS"].includes(instance.id),
    );
    document.nets = document.nets.filter(
      (net) => !["VDD", "VSS"].includes(net.id),
    );
    document.connectivityEvidence = document.connectivityEvidence.map(
      (evidence) =>
        evidence.kind === "net-name-hint" && evidence.netId === "block-1-A"
          ? { ...evidence, sourceName: "VDD" }
          : evidence,
    );

    const result = createDesignNetlistExport(project);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    // The input keeps its own node; the supply is the default one.
    expect(result.file.text).toContain("X1 VDD VSS VDD__2 out_node inverter");
    expect(result.diagnostics.map((item) => item.code)).toEqual([
      "DISAMBIGUATED_SOURCE_NET_NAME",
    ]);
  });

  it("requires explicit selection when two positive supplies are drawn", () => {
    // An inverter's body switches at V(VDD,VSS)/2: it needs both supplies.
    const project = analogBlockProject(["inverter"], inverterNets);
    const document = project.documents[0]!;
    document.instances.push({
      id: "VDDA",
      symbolId: "vdd-port",
      placement: null,
    });
    document.nets.push({
      id: "net-vdda",
      terminals: [{ instanceId: "VDDA", pinName: "P" }],
    });
    document.connectivityEvidence.push({
      id: "vdda-claim",
      kind: "name-claim",
      netId: "net-vdda",
      name: "VDDA",
      scope: "global",
      powerDomain: "vdd",
      owner: { kind: "power-marker", objectId: "VDDA" },
    });

    const result = createDesignNetlistExport(project);
    expect(result.status).toBe("blocked");
    expect(
      result.diagnostics.filter(
        (diagnostic) => diagnostic.code === "MISSING_BLOCK_SUPPLY",
      ),
    ).toHaveLength(1);
    document.nets
      .find((net) => net.id === "net-vdda")!
      .terminals.push({
        instanceId: "block-1",
        pinName: "VDD",
      });
    const explicit = createDesignNetlistExport(project);
    expect(explicit.status).toBe("ready");
    if (explicit.status !== "ready") return;
    expect(explicit.file.text).toContain(
      "X1 VDDA VSS in_node out_node inverter",
    );
  });

  it.each([
    {
      symbolId: "voltage-amplifier",
      connections: [
        ["IN", "input_node"],
        ["OUT", "output_node"],
      ] as const,
      card: "X1 VDD VSS input_node output_node voltage_amplifier",
    },
    {
      symbolId: "comparator-inputs-swapped",
      connections: [
        ["IN+", "positive_input"],
        ["IN-", "negative_input"],
        ["OUT", "output_node"],
      ] as const,
      card: "X1 VDD VSS positive_input negative_input output_node comparator",
    },
    {
      symbolId: "differential-transconductance",
      connections: [
        ["IN+", "positive_input"],
        ["IN-", "negative_input"],
        ["OUT", "output_node"],
      ] as const,
      card: "X1 VDD VSS positive_input negative_input output_node differential_transconductance",
    },
  ])("exports the $symbolId contract", ({ symbolId, connections, card }) => {
    const project = analogBlockProject([symbolId], connections);
    // The bare comparator target names a definition the Project supplies;
    // nothing built in defines it (#1255). The call reaches it by the
    // comparator's own Pins (#1928).
    if (card.endsWith(" comparator"))
      addOwnSubcircuit(project, "comparator", [
        "VDD",
        "VSS",
        "IN+",
        "IN-",
        "OUT",
      ]);
    const result = createDesignNetlistExport(project, {
      format: "spice",
      portCase: "upper",
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(card);
  });

  it.each([
    "opamp-differential",
    "opamp-differential-inputs-swapped",
    "opamp-differential-crossed",
    "opamp-differential-crossed-inputs-swapped",
  ])("keeps semantic P/N order for %s", (symbolId) => {
    const result = createDesignNetlistExport(
      analogBlockProject([symbolId], differentialNets),
      {
        format: "spice",
        portCase: "upper",
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain(".subckt dut VDD VSS");
    expect(result.file.text).toContain(
      "X1 VDD VSS plus_node minus_node positive_out negative_out opamp_differential",
    );
    expect(result.externalMasterCount).toBe(0);
  });

  it("exports legacy blocks without mutating missing reference or netlist data", () => {
    const project = analogBlockProject(
      ["opamp-differential-crossed-lettered-inputs-swapped"],
      differentialNets,
      false,
    );
    const before = structuredClone(project);

    const result = createDesignNetlistExport(project, {
      format: "spectre",
      portCase: "upper",
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain("subckt dut (VDD VSS)");
    expect(result.file.text).toContain(
      "X1 (VDD VSS plus_node minus_node positive_out negative_out) opamp_differential",
    );
    expect(result.file.text).toContain(
      "subckt opamp_differential (VDD VSS VIP VIN VOP VON)",
    );
    expect(result.file.text).toContain("VCM (ncm 0) vsource dc=vocm");
    expect(result.file.text).toContain(
      "EPLUS (VOP ncm VIP VIN) vcvs gain=gain/2",
    );
    expect(project).toEqual(before);
  });

  it("deduplicates one ideal model across visual variants", () => {
    const result = createDesignNetlistExport(
      analogBlockProject(
        ["opamp-differential", "opamp-differential-wide-crossed"],
        differentialNets,
      ),
      {
        format: "spice",
        portCase: "upper",
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.externalMasterCount).toBe(0);
    expect(
      result.file.text.match(/\.subckt opamp_differential\b/gu),
    ).toHaveLength(1);
    expect(result.file.text).toContain(
      [
        ".subckt opamp_differential VDD VSS VIP VIN VOP VON params: gain=1e6 vocm=0",
        "VCM ncm 0 DC {vocm}",
        "EPLUS VOP ncm VIP VIN {gain/2}",
        "EMINUS VON ncm VIN VIP {gain/2}",
      ].join("\n"),
    );
    expect(result.file.text).toContain(
      "X2 VDD VSS plus_node1 minus_node1 positive_out1 negative_out1 opamp_differential",
    );
  });

  it("switches formal supply spelling without changing ordinary signal nets", () => {
    const result = createDesignNetlistExport(
      analogBlockProject(["opamp-differential"], differentialNets),
      {
        format: "spectre",
        portCase: "lower",
      },
    );

    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(result.file.text).toContain("subckt dut (vdd vss)");
    expect(result.file.text).toContain(
      "X1 (vdd vss plus_node minus_node positive_out negative_out) opamp_differential",
    );
  });

  it.each([
    ["Vin", "VIN", "vin"],
    ["F_in_bar", "F_IN_bar", "f_in_bar"],
  ])(
    "applies the selected case to %s without changing its overbar marker",
    (name, uppercase, lowercase) => {
      const project = createEmptyProject("port-case", "Port Case", "dut");
      const document = project.documents[0]!;
      document.netlist!.name = "dut";
      document.instances.push({
        id: "P1",
        symbolId: "port",
        placement: null,
      });
      document.nets.push({
        id: "net-vin",
        terminals: [{ instanceId: "P1", pinName: "P" }],
      });
      document.netlist!.terminals.push({
        id: "terminal-vin",
        name,
        netId: "net-vin",
        direction: "input",
        interfaceInstanceIds: ["P1"],
      });

      const upper = createDesignNetlistExport(project, {
        portCase: "upper",
      });
      const lower = createDesignNetlistExport(project, {
        portCase: "lower",
      });

      expect(upper.status).toBe("ready");
      expect(lower.status).toBe("ready");
      if (upper.status !== "ready" || lower.status !== "ready") return;
      expect(upper.file.text).toContain(`.subckt dut ${uppercase}\n`);
      expect(lower.file.text).toContain(`.subckt dut ${lowercase}\n`);
    },
  );
});
