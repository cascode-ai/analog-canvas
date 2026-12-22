import {
  createEmptyProject,
  createRoutePath,
  type Annotation,
  type CircuitProject,
} from "@icm/model";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { buildProjectConnectivityIndex } from "../connectivity-index.js";
import { runErcChecks } from "./erc.js";

const dual = {
  schemaVersion: 1 as const,
  id: "dual",
  name: "Dual",
  viewBox: { x: -20, y: -20, width: 40, height: 40 },
  pins: [
    {
      name: "L",
      role: "passive",
      at: { x: -20, y: 0 },
      direction: "west" as const,
      presentation: { visibility: "visible" as const },
    },
    {
      name: "R",
      role: "passive",
      at: { x: 20, y: 0 },
      direction: "east" as const,
      presentation: { visibility: "visible" as const },
    },
  ],
  primitives: [
    { kind: "line" as const, from: { x: -10, y: 0 }, to: { x: 10, y: 0 } },
  ],
  variants: [],
};

const resolver = new InMemorySymbolResolver([...builtInSymbols, dual]);

const mos = {
  ...dual,
  id: "mos",
  name: "MOS",
  pins: [
    {
      name: "G",
      role: "gate",
      at: { x: -20, y: 0 },
      direction: "west" as const,
      presentation: { visibility: "visible" as const },
    },
    {
      name: "D",
      role: "drain",
      at: { x: 0, y: -20 },
      direction: "north" as const,
      presentation: { visibility: "visible" as const },
    },
    {
      name: "S",
      role: "source",
      at: { x: 0, y: 20 },
      direction: "south" as const,
      presentation: { visibility: "visible" as const },
    },
    {
      name: "B",
      role: "bulk",
      at: { x: 20, y: 0 },
      direction: "east" as const,
      presentation: { visibility: "visible" as const },
    },
  ],
  variants: [{ id: "three-terminal", hiddenPinNames: ["B"] }],
};

const roleResolver = new InMemorySymbolResolver([mos]);

function emptyProject(): CircuitProject {
  return createEmptyProject("erc", "ERC", "doc");
}

function instance(id: string, spiceName?: string) {
  return {
    id,
    symbolId: "dual",
    placement: {
      position: { x: 0, y: 0 },
      rotation: 0 as const,
      mirror: "none" as const,
    },
    ...(spiceName ? { reference: spiceName, netlist: { parameters: {} } } : {}),
  };
}

function run(project: CircuitProject) {
  return runErcChecks(
    project,
    buildProjectConnectivityIndex(project, resolver),
    resolver,
  );
}

function codes(project: CircuitProject): string[] {
  return run(project).map((diagnostic) => diagnostic.code);
}

describe("signal overbars", () => {
  it.each(["net-name", "cell-terminal-name"] as const)(
    "warns about a legacy barred %s without reinterpreting its electrical name",
    (kind) => {
      const project = emptyProject();
      const document = project.documents[0]!;
      document.nets.push({ id: "q", terminals: [] });
      const label: Annotation = {
        id: "q-label",
        kind: "net-label",
        binding:
          kind === "net-name"
            ? { kind, netId: "q" }
            : { kind, terminalId: "q-pin" },
        netId: "q",
        anchor: { kind: "free", position: { x: 0, y: 0 } },
        alignment: "start",
        rotation: 0,
        locked: false,
        formatOverride: {
          runs: [
            {
              kind: "span",
              style: "overbar",
              children: [{ kind: "text", value: "Q" }],
            },
          ],
        },
      };
      document.annotations.push(label);
      const claim = {
        id: "q-claim",
        kind: "name-claim" as const,
        netId: "q",
        name: "Q",
        scope: "local" as const,
        owner: { kind: "net-label" as const, annotationId: label.id },
      };
      document.connectivityEvidence.push(claim);
      const pin = {
        id: "q-pin",
        name: "Q",
        netId: "q",
        direction: "output" as const,
        interfaceInstanceIds: [],
        interfaceAnnotationId: label.id,
      };
      document.netlist!.terminals.push(pin);
      const before = structuredClone(project);
      const overbarWarnings = () =>
        run(project).filter(
          (item) => item.code === "ERC_OVERBAR_NAME_MISMATCH",
        );

      expect(overbarWarnings()).toEqual([
        expect.objectContaining({
          domain: "erc",
          severity: "warning",
          gateEligible: false,
          message: expect.stringMatching(/electrical name is Q.*Q_bar/u),
          primary: expect.objectContaining({
            kind: "annotation",
            objectId: label.id,
          }),
        }),
      ]);
      expect(project).toEqual(before);

      // The name, not the drawing, resolves the warning. Other styles do not
      // denote a separate signal.
      claim.name = pin.name = "Q_bar";
      expect(overbarWarnings()).toEqual([]);
      claim.name = pin.name = "Q";
      label.formatOverride = {
        runs: [
          {
            kind: "span",
            style: "bold",
            children: [{ kind: "text", value: "Q" }],
          },
        ],
      };
      expect(overbarWarnings()).toEqual([]);
    },
  );

  it("leaves Reference styling and literal aliases outside signal naming", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances.push(instance("part", "R1"));
    const label: Annotation = {
      id: "reference",
      kind: "instance-label",
      binding: { kind: "instance-reference", instanceId: "part" },
      formatOverride: {
        runs: [
          {
            kind: "span",
            style: "overbar",
            children: [{ kind: "text", value: "R1" }],
          },
        ],
      },
      anchor: {
        kind: "object",
        objectId: "part",
        localOffset: { x: 0, y: 0 },
        fallbackPosition: { x: 0, y: 0 },
      },
      alignment: "start",
      rotation: 0,
      locked: false,
    };
    document.annotations.push(label);
    expect(codes(project)).not.toContain("ERC_OVERBAR_NAME_MISMATCH");
    label.content = label.formatOverride;
    delete label.binding;
    delete label.formatOverride;
    expect(codes(project)).not.toContain("ERC_OVERBAR_NAME_MISMATCH");
  });
});

function foreignWireProject() {
  const project = emptyProject();
  const document = project.documents[0]!;
  document.instances.push(instance("part"));
  document.nets.push(
    { id: "pin", terminals: [{ instanceId: "part", pinName: "L" }] },
    { id: "wire", terminals: [] },
  );
  document.noConnects.push({
    id: "open-R",
    endpoint: { kind: "terminal", instanceId: "part", pinName: "R" },
  });
  document.junctions.push(
    { id: "left", netId: "wire", position: { x: -50, y: 0 } },
    { id: "right", netId: "wire", position: { x: 50, y: 0 } },
  );
  document.routes.push(
    createRoutePath({
      id: "foreign",
      netId: "wire",
      start: { kind: "junction", junctionId: "left" },
      end: { kind: "junction", junctionId: "right" },
      bends: [],
      modes: ["manual"],
    }),
  );
  return project;
}

it("checks a foreign wire with the shared index without scanning every Route for each pin", () => {
  const project = foreignWireProject();
  const document = project.documents[0]!;
  const index = buildProjectConnectivityIndex(project, resolver);
  const routes = index.documents.get(document.id)!.routingGeometry.routes;
  const originalValues = routes.values;
  const originalFind = document.instances.find;
  let fullReads = 0;
  let instanceReads = 0;
  document.instances.find = function (
    this: typeof document.instances,
    ...args: Parameters<typeof originalFind>
  ) {
    instanceReads++;
    return originalFind.apply(this, args);
  } as typeof originalFind;
  routes.values = function () {
    fullReads++;
    return originalValues.call(this);
  };
  try {
    const findings = runErcChecks(project, index, resolver).filter(
      (item) => item.code === "ERC_TOUCHING_NOT_CONNECTED",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: "erc:touching-not-connected:doc:part:L",
      severity: "warning",
      confidence: "high",
      gateEligible: false,
      parameters: {
        instanceId: "part",
        pinName: "L",
        routeId: "foreign",
        netId: "wire",
      },
    });
    expect(fullReads).toBe(0);
    // The non-geometry ERC producers still inspect the part. Pin geometry
    // must not add a fourth whole-instance search to those three reads.
    expect(instanceReads).toBeLessThanOrEqual(3);
  } finally {
    routes.values = originalValues;
    document.instances.find = originalFind;
  }
});

it("reads a replaced mutable part even when the caller retains its previous index", () => {
  const project = foreignWireProject();
  const document = project.documents[0]!;
  const index = buildProjectConnectivityIndex(project, resolver);
  document.instances[0] = {
    ...document.instances[0]!,
    placement: { position: { x: 500, y: 0 }, rotation: 0, mirror: "none" },
  };
  expect(
    runErcChecks(project, index, resolver).filter(
      (item) => item.code === "ERC_TOUCHING_NOT_CONNECTED",
    ),
  ).toEqual([]);
});

function roleRun(project: CircuitProject) {
  return runErcChecks(
    project,
    buildProjectConnectivityIndex(project, roleResolver),
    roleResolver,
  );
}

function roleInstance(variant?: string) {
  return {
    ...instance("M1"),
    symbolId: "mos",
    ...(variant ? { symbolVariantId: variant } : {}),
  };
}

function connectDrainAndSource(project: CircuitProject): void {
  project.documents[0]!.nets.push({
    id: "net-channel",

    terminals: [
      { instanceId: "M1", pinName: "D" },
      { instanceId: "M1", pinName: "S" },
    ],
  });
}

describe("ERC engine", () => {
  it("names swapped part labels, but not a deliberate display alias", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    for (const [index, id] of ["R9", "R10", "R5", "R3", "R2", "R1"].entries())
      document.instances.push({
        id,
        symbolId: "resistor",
        reference: id,
        placement: {
          position: { x: index * 100, y: 0 },
          rotation: 0,
          mirror: "none",
        },
        netlist: {
          binding: { kind: "primitive", deviceClass: "resistor" },
          parameters: {},
        },
      });
    const label = (
      id: string,
      owner: string,
      shows: { text: string } | { bound: true },
    ) =>
      document.annotations.push({
        id,
        kind: "instance-label",
        ...("bound" in shows
          ? { binding: { kind: "instance-reference", instanceId: owner } }
          : { content: { runs: [{ kind: "text", value: shows.text }] } }),
        anchor: {
          kind: "object",
          objectId: owner,
          localOffset: { x: 0, y: -30 },
          fallbackPosition: { x: 0, y: -30 },
        },
        alignment: "middle",
        rotation: 0,
        locked: false,
      });
    // As in the Gallery's two-stage op amp: M9 and M10 read each other.
    label("label-r9", "R9", { text: "R10" });
    label("label-r10", "R10", { text: "R9" });
    // One name for several parts: R5 is R5, and R3 shows R5 on purpose.
    label("label-r5", "R5", { bound: true });
    label("label-r3", "R3", { text: "R5" });
    // A name no part has, and text that is no name, stay silent too.
    label("label-r2", "R2", { text: "R7" });
    label("label-r1", "R1", { text: "gain stage" });
    const mismatches = run(project).filter(
      (diagnostic) => diagnostic.code === "ERC_LABEL_REFERENCE_MISMATCH",
    );
    expect(mismatches.map((item) => item.parameters)).toEqual([
      {
        instanceId: "R10",
        reference: "R10",
        labelText: "R9",
        namedInstanceId: "R9",
      },
      {
        instanceId: "R9",
        reference: "R9",
        labelText: "R10",
        namedInstanceId: "R10",
      },
    ]);
    expect(
      mismatches.find((item) => item.parameters.instanceId === "R9")?.message,
    ).toBe(
      "R9's name label reads R10, another part's name, while R10 reads R9. The netlist calls this part R9; untick Display alias on the label to show its own name.",
    );
  });

  it("reports a drawn part of a Net that only the data joins to the rest", () => {
    // Issue #1275: two drawn tail nodes were stored in the ground Net.
    const project = emptyProject();
    const document = project.documents[0]!;
    document.nets.push({
      id: "gnd",
      terminals: [{ instanceId: "G1", pinName: "0" }],
    });
    document.instances.push({
      id: "G1",
      symbolId: "ground",
      placement: { position: { x: 300, y: 10 }, rotation: 0, mirror: "none" },
    });
    for (const [id, x, y] of [
      ["a1", 0, 0],
      ["a2", 100, 0],
      ["b2", 400, 0],
      ["c1", 350, -50],
      ["c2", 350, 0],
      ["d1", 0, 100],
      ["d2", 100, 100],
    ] as const)
      document.junctions.push({
        id,
        netId: "gnd",
        position: { x, y },
        role: "route-anchor",
      });
    const wire = (
      id: string,
      from: { kind: "junction"; junctionId: string } | ReturnType<typeof pin>,
      to: string,
    ) =>
      createRoutePath({
        id,
        netId: "gnd",
        start: from,
        end: { kind: "junction", junctionId: to },
        bends: [],
        modes: ["manual"],
      });
    const junction = (junctionId: string) => ({
      kind: "junction" as const,
      junctionId,
    });
    const pin = () => ({
      kind: "terminal" as const,
      instanceId: "G1",
      pinName: "0",
    });
    document.routes.push(
      // Drawn on its own, with nothing naming it: only the data joins it.
      wire("tail", junction("a1"), "a2"),
      // The ground marker names this part.
      wire("ground", pin(), "b2"),
      // Ends on the ground wire: drawn together with it.
      wire("stub", junction("c1"), "c2"),
      // A label names this part.
      wire("labelled", junction("d1"), "d2"),
    );
    document.annotations.push({
      id: "label",
      kind: "net-label",
      binding: { kind: "net-name", netId: "gnd" },
      netId: "gnd",
      anchor: {
        kind: "route",
        routeId: "labelled",
        legId: document.routes.find((route) => route.id === "labelled")!
          .legs[0]!.id,
        t: 0.5,
        normalOffset: -10,
        direction: "forward",
        orientation: "horizontal",
        fallbackPosition: { x: 50, y: 90 },
      },
      alignment: "start",
      rotation: 0,
      locked: false,
    });

    const findings = run(project).filter(
      (diagnostic) => diagnostic.code === "ERC_NET_JOINED_ONLY_IN_DATA",
    );

    expect(findings).toEqual([
      expect.objectContaining({
        severity: "warning",
        gateEligible: false,
        primary: expect.objectContaining({ kind: "route", objectId: "tail" }),
        message: expect.stringContaining(
          "is joined to the rest of it only in the data",
        ),
      }),
    ]);
  });

  it("names a Net Label that is on no wire or pin, not one beside its own wire", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.nets.push(
      { id: "wired", terminals: [] },
      { id: "floating", terminals: [] },
    );
    document.junctions.push(
      {
        id: "A",
        netId: "wired",
        position: { x: 0, y: 0 },
        role: "route-anchor",
      },
      {
        id: "B",
        netId: "wired",
        position: { x: 100, y: 0 },
        role: "route-anchor",
      },
    );
    document.routes.push(
      createRoutePath({
        id: "stub",
        netId: "wired",
        start: { kind: "junction", junctionId: "A" },
        end: { kind: "junction", junctionId: "B" },
        bends: [],
        modes: ["manual"],
      }),
    );
    for (const [id, netId, name] of [
      ["on-its-wire", "wired", "BFT_h<7>"],
      ["pasted", "floating", "BFT_l<6>"],
    ] as const) {
      // Both are free text above the wire; only the first names its Net.
      document.annotations.push({
        id,
        kind: "net-label",
        binding: { kind: "net-name", netId },
        netId,
        anchor: { kind: "free", position: { x: 20, y: -15 } },
        alignment: "start",
        rotation: 0,
        locked: false,
      });
      document.connectivityEvidence.push({
        id: `claim-${id}`,
        kind: "name-claim",
        netId,
        name,
        scope: "local",
        owner: { kind: "net-label", annotationId: id },
      });
    }
    expect(
      run(project).filter(
        (diagnostic) => diagnostic.code === "ERC_NET_LABEL_NAMES_NOTHING",
      ),
    ).toEqual([
      expect.objectContaining({
        severity: "warning",
        gateEligible: false,
        message:
          "Net Label BFT_l<6> is on no wire or pin, so it names nothing; paste it onto its wire, or place it there with the Net Label tool (L)",
        parameters: { annotationId: "pasted", netId: "floating" },
      }),
    ]);
  });

  it("names a wire that ends in the open, but not a rail's end or a labelled end", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.nets.push({ id: "net", terminals: [] });
    for (const [id, x] of [
      ["A", 0],
      ["B", 100],
      ["C", 200],
      ["D", 300],
      ["E", 400],
      ["F", 500],
    ] as const)
      document.junctions.push({
        id,
        netId: "net",
        position: { x, y: 0 },
        role: "route-anchor",
      });
    const wire = (
      id: string,
      from: string,
      to: string,
      presentation?: "power-rail",
    ) =>
      createRoutePath({
        id,
        netId: "net",
        start: { kind: "junction", junctionId: from },
        end: { kind: "junction", junctionId: to },
        bends: [],
        modes: ["manual"],
        ...(presentation ? { presentation } : {}),
      });
    document.routes.push(
      wire("open", "A", "B"),
      wire("rail", "C", "D", "power-rail"),
      wire("named", "E", "F"),
    );
    document.annotations.push({
      id: "label",
      kind: "net-label",
      binding: { kind: "net-name", netId: "net" },
      netId: "net",
      anchor: {
        kind: "route",
        routeId: "named",
        legId: document.routes.find((route) => route.id === "named")!.legs[0]!
          .id,
        t: 0.5,
        normalOffset: -10,
        direction: "forward",
        orientation: "horizontal",
        fallbackPosition: { x: 450, y: -10 },
      },
      alignment: "start",
      rotation: 0,
      locked: false,
    });
    const dangling = run(project).filter(
      (diagnostic) => diagnostic.code === "ERC_DANGLING_WIRE",
    );
    // Both open ends of the plain wire. The rail and the wire carrying a
    // label stay silent.
    expect(dangling.map((item) => item.parameters)).toEqual([
      { routeId: "open", junctionId: "A" },
      { routeId: "open", junctionId: "B" },
    ]);
    expect(dangling[0]).toMatchObject({
      severity: "warning",
      gateEligible: false,
      message:
        "Wire open ends in the open at Junction A: no pin, other wire or label is there",
    });
  });

  it("leaves a wire end whose Junction stands on a pin off the dangling list (#2357)", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances.push(roleInstance());
    document.nets.push({
      id: "drain",
      terminals: [{ instanceId: "M1", pinName: "D" }],
    });
    document.junctions.push(
      {
        id: "pin-end",
        netId: "drain",
        position: { x: 0, y: -20 },
        role: "route-anchor",
      },
      {
        id: "open-end",
        netId: "drain",
        position: { x: 100, y: -20 },
        role: "route-anchor",
      },
    );
    document.routes.push(
      createRoutePath({
        id: "drain-wire",
        netId: "drain",
        start: { kind: "junction", junctionId: "pin-end" },
        end: { kind: "junction", junctionId: "open-end" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const dangling = roleRun(project).filter(
      (diagnostic) => diagnostic.code === "ERC_DANGLING_WIRE",
    );
    // The Junction at (0, -20) is the D pin's contact, so the wire reaches a
    // pin there. Only the far end, with nothing at it, ends in the open.
    expect(dangling.map((item) => item.parameters)).toEqual([
      { routeId: "drain-wire", junctionId: "open-end" },
    ]);
  });

  it("still names a wire end that stands on another Net's pin (#2357)", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances.push(roleInstance());
    document.nets.push(
      { id: "drain", terminals: [] },
      { id: "gate-net", terminals: [{ instanceId: "M1", pinName: "G" }] },
    );
    document.junctions.push(
      {
        id: "foreign-end",
        netId: "drain",
        position: { x: -20, y: 0 },
        role: "route-anchor",
      },
      {
        id: "open-end",
        netId: "drain",
        position: { x: 100, y: 0 },
        role: "route-anchor",
      },
    );
    document.routes.push(
      createRoutePath({
        id: "drain-wire",
        netId: "drain",
        start: { kind: "junction", junctionId: "foreign-end" },
        end: { kind: "junction", junctionId: "open-end" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const dangling = roleRun(project).filter(
      (diagnostic) => diagnostic.code === "ERC_DANGLING_WIRE",
    );
    // The G pin is another Net's endpoint: drawing over it does not connect,
    // so both ends of this wire remain open.
    expect(dangling.map((item) => item.parameters)).toEqual([
      { routeId: "drain-wire", junctionId: "foreign-end" },
      { routeId: "drain-wire", junctionId: "open-end" },
    ]);
  });

  it("counts a Net Label dragged off its stub as that stub's label (#1300)", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.nets.push({ id: "net", terminals: [] });
    document.junctions.push(
      { id: "A", netId: "net", position: { x: 0, y: 0 } },
      { id: "B", netId: "net", position: { x: 40, y: 0 } },
    );
    document.routes.push(
      createRoutePath({
        id: "stub",
        netId: "net",
        start: { kind: "junction", junctionId: "A" },
        end: { kind: "junction", junctionId: "B" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const label: Annotation = {
      id: "b0",
      kind: "net-label",
      binding: { kind: "net-name", netId: "net" },
      netId: "net",
      anchor: { kind: "free", position: { x: 20, y: -3 } },
      alignment: "middle",
      rotation: 0,
      locked: false,
    };
    document.annotations.push(label);
    const dangling = () =>
      run(project)
        .filter((diagnostic) => diagnostic.code === "ERC_DANGLING_WIRE")
        .map((item) => item.parameters);
    // Standing just above the stub, it names both of the stub's open ends.
    expect(dangling()).toEqual([]);
    // Far away it names the Net but not this wire.
    label.anchor = { kind: "free", position: { x: 300, y: 200 } };
    expect(dangling()).toEqual([
      { routeId: "stub", junctionId: "A" },
      { routeId: "stub", junctionId: "B" },
    ]);
  });

  it("says how many Instances the Cell holds but the sheet does not draw", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances.push(
      { id: "M9", reference: "M9", symbolId: "mos", placement: null },
      { id: "M10", reference: "M10", symbolId: "mos", placement: null },
    );
    const finding = run(project).find(
      (diagnostic) => diagnostic.code === "ERC_INSTANCE_NOT_DRAWN",
    );
    expect(finding?.severity).toBe("warning");
    expect(finding?.message).toContain("2 Instances");
    expect(finding?.message).toContain("M9, M10");
    expect(finding?.related).toHaveLength(1);

    // Drawn Instances are not the tray's business.
    document.instances[0]!.placement = {
      position: { x: 0, y: 0 },
      rotation: 0,
      mirror: "none",
    };
    document.instances[1]!.placement = {
      position: { x: 40, y: 0 },
      rotation: 0,
      mirror: "none",
    };
    expect(codes(project)).not.toContain("ERC_INSTANCE_NOT_DRAWN");
  });

  it("reports only unplaced Instances the Placement Tray can show", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances.push(
      instance("R1", "R1"),
      { ...instance("R2", "R2"), placement: null },
      { ...instance("R3", "R3"), placement: null },
    );
    const group = { id: "loads", memberIds: ["R1", "R2"], collapsed: true };
    document.instanceGroups = [group];
    const unplacedFinding = () =>
      run(project).find((finding) => finding.code === "ERC_INSTANCE_NOT_DRAWN");

    expect(unplacedFinding()).toMatchObject({ parameters: { count: 1 } });
    expect(unplacedFinding()?.message).toContain("(R3)");
    expect(unplacedFinding()?.related).toEqual([]);

    group.collapsed = false;
    expect(unplacedFinding()).toMatchObject({ parameters: { count: 2 } });
    expect(unplacedFinding()?.message).toContain("(R2, R3)");

    group.collapsed = true;
    document.instances[0]!.placement = null;
    expect(unplacedFinding()).toMatchObject({ parameters: { count: 3 } });
  });

  it("reports no Port direction conflict and rewrites no independent marker", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances.push(
      { id: "P1", symbolId: "port", placement: null },
      { id: "P2", symbolId: "port", placement: null },
    );
    document.nets.push(
      { id: "net-a", terminals: [{ instanceId: "P1", pinName: "P" }] },
      { id: "net-b", terminals: [{ instanceId: "P2", pinName: "P" }] },
    );
    document.netlist!.terminals.push(
      {
        id: "terminal-a",
        name: "BUS",
        netId: "net-a",
        direction: "input",
        interfaceInstanceIds: ["P1"],
      },
      {
        id: "terminal-b",
        name: "bus",
        netId: "net-b",
        direction: "output",
        interfaceInstanceIds: ["P2"],
      },
    );
    const before = structuredClone(project);

    // A direction is a drawing hint: no ERC finding names it.
    expect(
      run(project).filter((diagnostic) => /DIRECTION/u.test(diagnostic.code)),
    ).toEqual([]);
    expect(project).toEqual(before);
  });

  it("is silent on a clean project where every pin is connected", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [instance("I1", "M1"), instance("I2", "M2")];
    document.nets = [
      {
        id: "net-1",
        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I2", pinName: "L" },
        ],
      },
      {
        id: "net-2",
        terminals: [
          { instanceId: "I1", pinName: "R" },
          { instanceId: "I2", pinName: "R" },
        ],
      },
    ];
    expect(run(project)).toEqual([]);
  });

  it("warns when both pins of a two-pin part are on one Net", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [instance("I1", "R1")];
    document.nets = [
      {
        id: "net-1",
        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I1", pinName: "R" },
        ],
      },
    ];

    expect(run(project)).toEqual([
      expect.objectContaining({
        code: "ERC_SHORTED_DEVICE",
        severity: "warning",
        gateEligible: false,
        primary: expect.objectContaining({
          kind: "instance",
          objectId: "I1",
        }),
        related: [
          expect.objectContaining({ kind: "terminal", objectId: "I1:L" }),
          expect.objectContaining({ kind: "terminal", objectId: "I1:R" }),
        ],
        parameters: { instanceId: "I1", netId: "net-1" },
      }),
    ]);
  });

  it("does not call a dummy transistor tied to one Net shorted", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [
      {
        id: "M1",
        symbolId: "mos",
        placement: {
          position: { x: 0, y: 0 },
          rotation: 0,
          mirror: "none",
        },
      },
    ];
    document.nets = [
      {
        id: "vss",
        terminals: ["G", "D", "S", "B"].map((pinName) => ({
          instanceId: "M1",
          pinName,
        })),
      },
    ];

    expect(
      roleRun(project).filter((item) => item.code === "ERC_SHORTED_DEVICE"),
    ).toEqual([]);
  });

  it("reports a pin a wire of another Net passes straight through", () => {
    // Geometry never makes a connection and a Crossing is not a Junction, so
    // nothing repairs this: the author sees a wire reaching the pin and the
    // netlist sees a pin on a different Net. Nothing else says so.
    const project = emptyProject();
    const document = project.documents[0]!;
    // I1 sits at the origin: L at (-20, 0), R at (20, 0).
    document.instances = [
      instance("I1", "M1"),
      {
        id: "I2",
        symbolId: "dual",
        reference: "M2",
        netlist: { parameters: {} },
        placement: {
          position: { x: 0, y: -40 },
          rotation: 0 as const,
          mirror: "none" as const,
        },
      },
    ];
    document.nets = [
      {
        id: "net-pins",
        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I1", pinName: "R" },
        ],
      },
      {
        id: "net-wire",
        terminals: [
          { instanceId: "I2", pinName: "L" },
          { instanceId: "I2", pinName: "R" },
        ],
      },
    ];
    // A wire of net-wire that detours down through both of I1's pins.
    document.routes = [
      createRoutePath({
        id: "route-through",
        netId: "net-wire",
        start: { kind: "terminal", instanceId: "I2", pinName: "L" },
        end: { kind: "terminal", instanceId: "I2", pinName: "R" },
        bends: [
          { x: -20, y: 0 },
          { x: 20, y: 0 },
        ],
        modes: ["manual", "manual", "manual"],
      }),
    ];

    const findings = run(project).filter(
      (diagnostic) => diagnostic.code === "ERC_TOUCHING_NOT_CONNECTED",
    );
    expect(
      findings.map((diagnostic) => diagnostic.parameters?.["pinName"]),
    ).toEqual(["L", "R"]);
    expect(findings[0]!.message).toContain("belongs to a different Net");
    expect(findings[0]!.parameters?.["routeId"]).toBe("route-through");

    // The same wire on the same Net is the ordinary connected case.
    document.nets[0]!.id = "net-wire-2";
    document.routes[0]!.netId = "net-wire-2";
    document.nets[1]!.terminals.push(
      { instanceId: "I1", pinName: "L" },
      { instanceId: "I1", pinName: "R" },
    );
    document.nets = [document.nets[1]!];
    document.routes[0]!.netId = document.nets[0]!.id;
    expect(
      run(project).filter(
        (diagnostic) => diagnostic.code === "ERC_TOUCHING_NOT_CONNECTED",
      ),
    ).toEqual([]);
  });

  it("reports two parts' pins on one point that are not on one Net", () => {
    // A Port set on a gate, or a Ground on a Port, reads as joined, but the
    // netlist keeps them apart and a copy of the drawing joins them.
    type Document = CircuitProject["documents"][number];
    const net = (id: string, ...terminals: string[]) => ({
      id,
      terminals: terminals.map((terminal) => {
        const [instanceId, pinName] = terminal.split(".");
        return { instanceId: instanceId!, pinName: pinName! };
      }),
    });
    // I1.R and I2.L both sit at (20, 0); no wire is drawn.
    const touching = (
      nets: Document["nets"],
      noConnects: Document["noConnects"] = [],
    ) => {
      const project = emptyProject();
      const document = project.documents[0]!;
      document.instances = [
        instance("I1"),
        {
          ...instance("I2"),
          placement: {
            position: { x: 40, y: 0 },
            rotation: 0 as const,
            mirror: "none" as const,
          },
        },
      ];
      document.nets = nets;
      document.noConnects = noConnects;
      return run(project).filter(
        (diagnostic) => diagnostic.code === "ERC_TOUCHING_NOT_CONNECTED",
      );
    };

    const [finding, ...rest] = touching([
      net("net-a", "I1.L", "I1.R"),
      net("net-b", "I2.L", "I2.R"),
    ]);
    expect(rest).toEqual([]);
    expect(finding!.parameters).toEqual({
      instanceId: "I1",
      pinName: "R",
      otherInstanceId: "I2",
      otherPinName: "L",
    });
    // A pin on nothing at that point is reported too.
    expect(
      touching([net("net-a", "I1.L", "I1.R")]).map(
        (diagnostic) => diagnostic.message,
      ),
    ).toEqual(["Pins I1.R and I2.L sit on one point without being connected"]);
    // Pins on one Net are the ordinary joined case.
    expect(
      touching([net("net-joined", "I1.L", "I1.R", "I2.L", "I2.R")]),
    ).toEqual([]);
    // A pin the author declared open has been answered for.
    expect(
      touching([net("net-a", "I1.L", "I1.R"), net("net-b", "I2.R")], [
        {
          id: "nc-1",
          endpoint: { kind: "terminal", instanceId: "I2", pinName: "L" },
        },
      ] as Document["noConnects"]),
    ).toEqual([]);
  });

  it("ignores hidden Net Labels when checking ERC_NET_LABEL_NAMES_NOTHING and ERC_OVERBAR_NAME_MISMATCH (#2645)", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.nets.push(
      { id: "process-empty", terminals: [] },
      { id: "visible-empty", terminals: [] },
      { id: "overbar-net", terminals: [] },
    );
    document.annotations.push(
      {
        id: "process-supply-hidden",
        kind: "net-label",
        binding: { kind: "net-name", netId: "process-empty" },
        netId: "process-empty",
        anchor: { kind: "free", position: { x: 0, y: 0 } },
        alignment: "start",
        rotation: 0,
        locked: false,
        visible: false,
      },
      {
        id: "visible-orphan",
        kind: "net-label",
        binding: { kind: "net-name", netId: "visible-empty" },
        netId: "visible-empty",
        anchor: { kind: "free", position: { x: 20, y: 0 } },
        alignment: "start",
        rotation: 0,
        locked: false,
      },
      {
        id: "hidden-overbar",
        kind: "net-label",
        binding: { kind: "net-name", netId: "overbar-net" },
        netId: "overbar-net",
        anchor: { kind: "free", position: { x: 40, y: 0 } },
        alignment: "start",
        rotation: 0,
        locked: false,
        visible: false,
        formatOverride: {
          runs: [
            {
              kind: "span",
              style: "overbar",
              children: [{ kind: "text", value: "EN" }],
            },
          ],
        },
      },
      {
        id: "visible-overbar",
        kind: "net-label",
        binding: { kind: "net-name", netId: "overbar-net" },
        netId: "overbar-net",
        anchor: { kind: "free", position: { x: 60, y: 0 } },
        alignment: "start",
        rotation: 0,
        locked: false,
        formatOverride: {
          runs: [
            {
              kind: "span",
              style: "overbar",
              children: [{ kind: "text", value: "EN" }],
            },
          ],
        },
      },
    );
    document.connectivityEvidence.push(
      {
        id: "claim-hidden",
        kind: "name-claim",
        netId: "process-empty",
        name: "0",
        scope: "global",
        powerDomain: "ground",
        owner: { kind: "net-label", annotationId: "process-supply-hidden" },
      },
      {
        id: "claim-visible",
        kind: "name-claim",
        netId: "visible-empty",
        name: "FLOATING",
        scope: "local",
        owner: { kind: "net-label", annotationId: "visible-orphan" },
      },
      {
        id: "claim-overbar",
        kind: "name-claim",
        netId: "overbar-net",
        name: "EN",
        scope: "local",
        owner: { kind: "net-label", annotationId: "hidden-overbar" },
      },
      {
        id: "claim-visible-overbar",
        kind: "name-claim",
        netId: "overbar-net",
        name: "EN",
        scope: "local",
        owner: { kind: "net-label", annotationId: "visible-overbar" },
      },
    );
    document.junctions.push({
      id: "overbar-j",
      netId: "overbar-net",
      position: { x: 60, y: 0 },
      role: "route-anchor",
    });
    const diagnostics = run(project);
    expect(
      diagnostics
        .filter((item) => item.code === "ERC_NET_LABEL_NAMES_NOTHING")
        .map((item) => item.parameters),
    ).toEqual([{ annotationId: "visible-orphan", netId: "visible-empty" }]);
    expect(
      diagnostics
        .filter((item) => item.code === "ERC_OVERBAR_NAME_MISMATCH")
        .map((item) => item.parameters),
    ).toEqual([{ annotationId: "visible-overbar", name: "EN" }]);
  });

  it("treats a Junction landing on another Route of the same Logical Net as connected, not dangling (#2645)", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.nets.push(
      { id: "trunk-net", terminals: [] },
      { id: "foreign-net", terminals: [] },
    );
    document.junctions.push(
      {
        id: "T0",
        netId: "trunk-net",
        position: { x: 0, y: 0 },
        role: "route-anchor",
      },
      {
        id: "T1",
        netId: "trunk-net",
        position: { x: 100, y: 0 },
        role: "route-anchor",
      },
      {
        id: "tap-start",
        netId: "trunk-net",
        position: { x: 50, y: 40 },
        role: "route-anchor",
      },
      {
        id: "tap-on-trunk",
        netId: "trunk-net",
        position: { x: 50, y: 0 },
        role: "branch",
      },
      {
        id: "F0",
        netId: "foreign-net",
        position: { x: 0, y: 80 },
        role: "route-anchor",
      },
      {
        id: "F1",
        netId: "foreign-net",
        position: { x: 100, y: 80 },
        role: "route-anchor",
      },
      {
        id: "bad-start",
        netId: "trunk-net",
        position: { x: 50, y: 120 },
        role: "route-anchor",
      },
      {
        id: "bad-on-foreign",
        netId: "trunk-net",
        position: { x: 50, y: 80 },
        role: "branch",
      },
    );
    document.routes.push(
      createRoutePath({
        id: "trunk",
        netId: "trunk-net",
        start: { kind: "junction", junctionId: "T0" },
        end: { kind: "junction", junctionId: "T1" },
        bends: [],
        modes: ["manual"],
        presentation: "power-rail",
      }),
      createRoutePath({
        id: "bulk-tap",
        netId: "trunk-net",
        start: { kind: "junction", junctionId: "tap-start" },
        end: { kind: "junction", junctionId: "tap-on-trunk" },
        bends: [],
        modes: ["manual"],
        presentation: "bulk-dashed",
      }),
      createRoutePath({
        id: "foreign-trunk",
        netId: "foreign-net",
        start: { kind: "junction", junctionId: "F0" },
        end: { kind: "junction", junctionId: "F1" },
        bends: [],
        modes: ["manual"],
        presentation: "power-rail",
      }),
      createRoutePath({
        id: "bad-tap",
        netId: "trunk-net",
        start: { kind: "junction", junctionId: "bad-start" },
        end: { kind: "junction", junctionId: "bad-on-foreign" },
        bends: [],
        modes: ["manual"],
      }),
    );
    // `tap-on-trunk` lands on same-net `trunk`, so it is not dangling;
    // `tap-start`, `bad-start`, and `bad-on-foreign` (different Net!) still report.
    // A hidden free Net Label right beside `tap-start` must NOT suppress it.
    document.annotations.push({
      id: "hidden-free-label",
      kind: "net-label",
      binding: { kind: "net-name", netId: "trunk-net" },
      netId: "trunk-net",
      anchor: { kind: "free", position: { x: 50, y: 40 } },
      alignment: "start",
      rotation: 0,
      locked: false,
      visible: false,
    });
    const dangling = run(project)
      .filter((diagnostic) => diagnostic.code === "ERC_DANGLING_WIRE")
      .map((diagnostic) => diagnostic.parameters);
    expect(dangling).toEqual([
      { routeId: "bad-tap", junctionId: "bad-on-foreign" },
      { routeId: "bad-tap", junctionId: "bad-start" },
      { routeId: "bulk-tap", junctionId: "tap-start" },
    ]);
  });

  it("matches all member Logical Nets for multi-bit bus pins in ERC_TOUCHING_NOT_CONNECTED (#2645)", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances.push(instance("P_BUS"), {
      ...instance("X_BUS"),
      placement: { position: { x: 100, y: 0 }, rotation: 0, mirror: "none" },
    });
    document.nets.push(
      {
        id: "bus-bit-0",
        terminals: [
          { instanceId: "P_BUS", pinName: "R", memberId: "m0" },
          { instanceId: "X_BUS", pinName: "L", memberId: "m0" },
        ],
      },
      {
        id: "bus-bit-1",
        terminals: [
          { instanceId: "P_BUS", pinName: "R", memberId: "m1" },
          { instanceId: "X_BUS", pinName: "L", memberId: "m1" },
        ],
      },
      { id: "unrelated", terminals: [] },
    );
    document.routes.push({
      ...createRoutePath({
        id: "bus-route",
        netId: "bus-bit-0",
        start: { kind: "terminal", instanceId: "P_BUS", pinName: "R" },
        end: { kind: "terminal", instanceId: "X_BUS", pinName: "L" },
        bends: [],
        modes: ["manual"],
      }),
      members: [
        {
          id: "bus-route-m0",
          netId: "bus-bit-0",
          startMemberId: "m0",
          endMemberId: "m0",
        },
        {
          id: "bus-route-m1",
          netId: "bus-bit-1",
          startMemberId: "m1",
          endMemberId: "m1",
        },
      ],
    });
    // Multi-bit bus pins on their own bus route must not trigger ERC_TOUCHING_NOT_CONNECTED.
    expect(
      run(project).filter((item) => item.code === "ERC_TOUCHING_NOT_CONNECTED"),
    ).toEqual([]);

    // Adding an unrelated wire across P_BUS.R must still report ERC_TOUCHING_NOT_CONNECTED.
    const withForeign: CircuitProject = {
      ...project,
      documents: [
        {
          ...document,
          junctions: [
            ...document.junctions,
            {
              id: "U0",
              netId: "unrelated",
              position: { x: 20, y: -40 },
              role: "route-anchor",
            },
            {
              id: "U1",
              netId: "unrelated",
              position: { x: 20, y: 40 },
              role: "route-anchor",
            },
          ],
          routes: [
            ...document.routes,
            createRoutePath({
              id: "unrelated-wire",
              netId: "unrelated",
              start: { kind: "junction", junctionId: "U0" },
              end: { kind: "junction", junctionId: "U1" },
              bends: [],
              modes: ["manual"],
            }),
          ],
        },
      ],
    };
    expect(
      run(withForeign)
        .filter((item) => item.code === "ERC_TOUCHING_NOT_CONNECTED")
        .map((item) => item.parameters),
    ).toEqual([
      {
        instanceId: "P_BUS",
        pinName: "R",
        routeId: "unrelated-wire",
        netId: "unrelated",
      },
    ]);

    // Coincident multi-bit bus pins sharing a member Logical Net stay quiet.
    const coincidentBus: CircuitProject = {
      ...emptyProject(),
      documents: [
        {
          ...emptyProject().documents[0]!,
          instances: [
            instance("A"),
            {
              ...instance("B"),
              placement: {
                position: { x: 40, y: 0 },
                rotation: 0 as const,
                mirror: "none" as const,
              },
            },
          ],
          nets: [
            {
              id: "b0",
              terminals: [
                { instanceId: "A", pinName: "R", memberId: "m0" },
                { instanceId: "B", pinName: "L", memberId: "m0" },
              ],
            },
            {
              id: "b1",
              terminals: [
                { instanceId: "A", pinName: "R", memberId: "m1" },
                { instanceId: "B", pinName: "L", memberId: "m1" },
              ],
            },
          ],
        },
      ],
    };
    expect(
      run(coincidentBus).filter(
        (item) => item.code === "ERC_TOUCHING_NOT_CONNECTED",
      ),
    ).toEqual([]);
  });

  it("flags unconnected visible pins and suppresses them via NoConnect", () => {
    const project = emptyProject();
    project.documents[0]!.instances = [instance("I1")];
    expect(codes(project)).toEqual([
      "ERC_UNCONNECTED_PIN",
      "ERC_UNCONNECTED_PIN",
    ]);

    // Declaring L as NoConnect removes its warning; R remains.
    project.documents[0]!.noConnects = [
      {
        id: "nc1",
        endpoint: { kind: "terminal", instanceId: "I1", pinName: "L" },
      },
    ];
    expect(codes(project)).toEqual(["ERC_UNCONNECTED_PIN"]);
    expect(run(project)[0]!.primary).toMatchObject({
      kind: "terminal",
      endpoint: { kind: "terminal", instanceId: "I1", pinName: "R" },
    });
  });

  it("does not let source provenance exempt a currently singleton pin", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [instance("I1")];
    document.nets.push({
      id: "net-imported-singleton",
      terminals: [{ instanceId: "I1", pinName: "L" }],
    });
    document.connectivityEvidence.push({
      id: "source-singleton",
      kind: "spice-source",
      netId: "net-imported-singleton",
      sourceNetId: "source-nbit",
    });
    document.noConnects.push({
      id: "nc-right",
      endpoint: { kind: "terminal", instanceId: "I1", pinName: "R" },
    });

    expect(codes(project)).toEqual(["ERC_UNCONNECTED_PIN"]);
  });

  it("does not flag an implicit pin even when unconnected", () => {
    const implicitResolver = new InMemorySymbolResolver([
      {
        ...dual,
        id: "withImplicit",
        pins: [
          ...dual.pins,
          {
            name: "X",
            role: "passive",
            at: { x: 0, y: -20 },
            direction: "north" as const,
            presentation: { visibility: "implicit" as const },
          },
        ],
      },
    ]);
    const project = emptyProject();
    project.documents[0]!.instances = [
      { ...instance("I1"), symbolId: "withImplicit" },
    ];
    project.documents[0]!.nets = [
      {
        id: "net-1",

        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I1", pinName: "R" },
        ],
      },
    ];
    // L and R are connected; X is implicit and therefore not required.
    expect(
      runErcChecks(
        project,
        buildProjectConnectivityIndex(project, implicitResolver),
        implicitResolver,
      ),
    ).toEqual([]);
  });

  it("leaves an op-amp's shown supply pin unwired on its Auto rail (#1833)", () => {
    const library = new InMemorySymbolResolver(builtInSymbols);
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [
      {
        id: "U1",
        symbolId: "opamp",
        symbolVariantId: "supply-pins",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
      },
    ];
    document.nets = [
      {
        id: "net-1",
        terminals: ["IN+", "IN-", "OUT"].map((pinName) => ({
          instanceId: "U1",
          pinName,
        })),
      },
    ];
    // Unwired, VDD and VSS take the Cell's supplies, as they do hidden.
    expect(
      runErcChecks(
        project,
        buildProjectConnectivityIndex(project, library),
        library,
      ),
    ).toEqual([]);
  });

  it("reports a supply pin a symbol always draws, left unwired", () => {
    // Its default variant draws VDD, so no Properties row sets its Net.
    const railed = {
      ...dual,
      id: "railed",
      pins: [
        ...dual.pins,
        {
          name: "VDD",
          role: "positive-supply",
          at: { x: 0, y: -20 },
          direction: "north" as const,
          presentation: { visibility: "visible" as const },
        },
      ],
    };
    const library = new InMemorySymbolResolver([...builtInSymbols, railed]);
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [
      {
        id: "I1",
        symbolId: "railed",
        placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
      },
    ];
    document.nets = [
      {
        id: "net-1",
        terminals: ["L", "R"].map((pinName) => ({
          instanceId: "I1",
          pinName,
        })),
      },
    ];
    expect(
      runErcChecks(
        project,
        buildProjectConnectivityIndex(project, library),
        library,
      ).map((diagnostic) => [diagnostic.code, diagnostic.parameters?.pinName]),
    ).toEqual([["ERC_UNCONNECTED_PIN", "VDD"]]);
  });

  it("distinguishes an electrically floating gate from generic pins", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [roleInstance()];
    connectDrainAndSource(project);
    document.nets.push(
      {
        id: "net-gate-only",

        terminals: [{ instanceId: "M1", pinName: "G" }],
      },
      {
        id: "net-vss",

        terminals: [{ instanceId: "M1", pinName: "B" }],
      },
    );

    const diagnostics = roleRun(project);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "ERC_FLOATING_GATE",
        primary: expect.objectContaining({ objectId: "M1:G" }),
        related: [expect.objectContaining({ objectId: "net-gate-only" })],
      }),
    );
    expect(diagnostics.map((diagnostic) => diagnostic.code)).not.toContain(
      "ERC_UNCONNECTED_PIN",
    );
  });

  it("reports a Net that shorts reviewed VDD and ground symbols", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [
      { id: "VDD1", symbolId: "vdd-port", placement: null },
      { id: "GND1", symbolId: "ground", placement: null },
    ];
    document.nets = [
      {
        id: "net-short",

        terminals: [
          { instanceId: "VDD1", pinName: "P" },
          { instanceId: "GND1", pinName: "0" },
        ],
      },
    ];
    document.connectivityEvidence = [
      {
        id: "claim-vdd-short",
        kind: "name-claim",
        netId: "net-short",
        name: "VDD",
        scope: "local",
        powerDomain: "vdd",
        owner: { kind: "net-label", annotationId: "test-net-label-1" },
      },
      {
        id: "claim-ground-short",
        kind: "name-claim",
        netId: "net-short",
        name: "0",
        scope: "local",
        powerDomain: "ground",
        owner: { kind: "net-label", annotationId: "test-net-label-2" },
      },
    ];

    expect(run(project)).toContainEqual(
      expect.objectContaining({
        code: "ERC_POWER_DOMAIN_CONFLICT",
        severity: "error",
        primary: expect.objectContaining({ objectId: "net-short" }),
      }),
    );
  });

  it("suppresses role-specific ERC warnings with explicit NoConnect", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [roleInstance()];
    connectDrainAndSource(project);
    document.noConnects = [
      {
        id: "nc-gate",
        endpoint: { kind: "terminal", instanceId: "M1", pinName: "G" },
      },
      {
        id: "nc-bulk",
        endpoint: { kind: "terminal", instanceId: "M1", pinName: "B" },
      },
    ];

    expect(roleRun(project)).toEqual([]);
  });

  it.each(["nmos", "pmos"] as const)(
    "does not warn when an omitted %s bulk has a netlist polarity default",
    (symbolId) => {
      const project = emptyProject();
      project.documents[0]!.instances = [
        { ...instance("M1"), symbolId, symbolVariantId: "textbook-3terminal" },
      ];
      connectDrainAndSource(project);

      expect(
        run(project).filter(
          (diagnostic) => diagnostic.code === "ERC_BULK_UNRESOLVED",
        ),
      ).toEqual([]);
    },
  );

  it("does not treat MOS bulk pins alone as an external body reference", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [
      roleInstance("three-terminal"),
      { ...roleInstance("three-terminal"), id: "M2" },
    ];
    document.nets.push({
      id: "net-bulk-only",

      terminals: [
        { instanceId: "M1", pinName: "B" },
        { instanceId: "M2", pinName: "B" },
      ],
    });

    expect(
      roleRun(project).filter(
        (diagnostic) => diagnostic.code === "ERC_BULK_UNRESOLVED",
      ),
    ).toHaveLength(2);
  });

  it("does not treat SPICE source provenance as an electrical bulk connection", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [roleInstance("three-terminal")];
    connectDrainAndSource(project);
    document.nets.push({
      id: "net-source-bulk",
      terminals: [{ instanceId: "M1", pinName: "B" }],
    });
    document.connectivityEvidence.push({
      id: "source-bulk",
      kind: "spice-source",
      netId: "net-source-bulk",
      sourceNetId: "source-vss",
    });

    expect(
      roleRun(project).filter(
        (diagnostic) => diagnostic.code === "ERC_BULK_UNRESOLVED",
      ),
    ).toHaveLength(1);
  });

  it("flags two instances sharing a normalized Instance Reference", () => {
    const project = emptyProject();
    project.documents[0]!.instances = [
      instance("I1", "M1"),
      instance("I2", "m1"),
    ];
    project.documents[0]!.nets = [
      {
        id: "net-1",

        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I1", pinName: "R" },
          { instanceId: "I2", pinName: "L" },
          { instanceId: "I2", pinName: "R" },
        ],
      },
    ];
    const diagnostic = run(project).find(
      (item) => item.code === "ERC_DUPLICATE_INSTANCE_REFERENCE",
    );
    expect(diagnostic).toBeDefined();
    expect(diagnostic!.severity).toBe("error");
    expect(diagnostic!.related).toHaveLength(1);
  });

  it("treats equal local names as one logical Net without physically merging", () => {
    const project = emptyProject();
    project.documents[0]!.instances = [instance("I1"), instance("I2")];
    project.documents[0]!.nets = [
      {
        id: "net-a",

        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I2", pinName: "L" },
        ],
      },
      {
        id: "net-b",

        terminals: [{ instanceId: "I1", pinName: "R" }],
      },
    ];
    // Two Base Nets carrying the same local name.
    project.documents[0]!.connectivityEvidence = ["net-a", "net-b"].map(
      (netId) => ({
        id: `claim-${netId}`,
        kind: "name-claim" as const,
        netId,
        name: "OUT",
        owner: { kind: "net-label" as const, annotationId: `label-${netId}` },
        scope: "local" as const,
      }),
    );
    expect(run(project).map((item) => item.code)).not.toContain(
      "ERC_NET_NAME_CONFLICT",
    );
  });

  it("accepts repeated global ground markers as one logical Net", () => {
    const project = emptyProject();
    project.documents[0]!.instances = [
      {
        id: "GND1",
        symbolId: "ground",
        placement: null,
      },
      {
        id: "GND2",
        symbolId: "ground",
        placement: null,
      },
      {
        id: "M1",
        symbolId: "nmos",
        placement: null,
      },
    ];
    project.documents[0]!.nets = [
      {
        id: "net-ground-1",

        terminals: [{ instanceId: "GND1", pinName: "0" }],
      },
      {
        id: "net-ground-2",

        terminals: [{ instanceId: "GND2", pinName: "0" }],
      },
      {
        id: "net-global-0",

        terminals: [{ instanceId: "M1", pinName: "B" }],
      },
    ];

    expect(codes(project)).not.toContain("ERC_NET_NAME_CONFLICT");
    expect(codes(project)).not.toContain("ERC_POWER_DOMAIN_CONFLICT");
  });

  it("defensively reports a NoConnect endpoint that is also on a Net", () => {
    // The schema invariant (WP-R7) rejects this at parse/Edit-Engine time; ERC
    // repeats the check defensively. Construct the invalid state via a cast.
    const project = emptyProject();
    project.documents[0]!.instances = [instance("I1"), instance("I2")];
    project.documents[0]!.nets = [
      {
        id: "net-1",

        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I2", pinName: "L" },
        ],
      },
    ];
    project.documents[0]!.noConnects = [
      {
        id: "nc1",
        endpoint: { kind: "terminal", instanceId: "I1", pinName: "L" },
      },
    ];
    const diagnostics = runErcChecks(
      project as CircuitProject,
      buildProjectConnectivityIndex(project as CircuitProject, resolver),
      resolver,
    );
    expect(
      diagnostics.some((item) => item.code === "ERC_NO_CONNECT_CONFLICT"),
    ).toBe(true);
  });

  it("reports unresolved symbols instead of silently skipping their pins", () => {
    const project = emptyProject();
    project.documents[0]!.instances = [
      { ...instance("I1"), symbolId: "missing-symbol" },
    ];
    const diagnostics = run(project);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        code: "ERC_UNRESOLVED_SYMBOL",
        primary: expect.objectContaining({ objectId: "I1" }),
      }),
    );
  });

  it("reports invalid built-in device parameters from existing documents", () => {
    const project = emptyProject();
    project.documents[0]!.instances = [
      {
        id: "V1",
        symbolId: "voltage-source",
        placement: {
          position: { x: 0, y: 0 },
          rotation: 0,
          mirror: "none",
        },
        reference: "V1",
        netlist: {
          parameters: {
            dc: "1",
            waveform: "triangle",
            madeUp: "1",
            freq: "2k",
            frequency: "banana",
          },
        },
      },
    ];
    const diagnostics = run(project);
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "ERC_INVALID_DEVICE_PARAMETER",
          primary: expect.objectContaining({ objectId: "V1" }),
        }),
        expect.objectContaining({
          code: "ERC_UNKNOWN_DEVICE_PARAMETER",
          primary: expect.objectContaining({ objectId: "V1" }),
          message: expect.stringContaining("allowed parameters"),
        }),
        // #1268: a stored value an Agent once wrote, from before the check.
        expect.objectContaining({
          code: "ERC_UNKNOWN_DEVICE_PARAMETER",
          message: expect.stringContaining(
            "unknown parameter freq (did you mean frequency?)",
          ),
        }),
        expect.objectContaining({
          code: "ERC_INVALID_DEVICE_PARAMETER",
          message:
            'Instance V1 parameter frequency is "banana", which is neither a SPICE number nor an expression in braces',
        }),
      ]),
    );
  });

  it("refuses a MOS width or length of zero or less, not an expression (#3163)", () => {
    const project = emptyProject();
    const findings = (w: string, l: string, symbolId = "nmos") => {
      project.documents[0]!.instances = [
        {
          id: "M1",
          symbolId,
          reference: "M1",
          placement: {
            position: { x: 0, y: 0 },
            rotation: 0,
            mirror: "none",
          },
          netlist: { parameters: { w, l } },
        },
      ];
      return run(project)
        .filter((item) => item.code === "ERC_INVALID_DEVICE_PARAMETER")
        .map((item) => item.message);
    };
    expect(findings("-3u", "0")).toEqual([
      'Instance M1 parameter w is "-3u"; a MOS width or length must be above zero',
      'Instance M1 parameter l is "0"; a MOS width or length must be above zero',
    ]);
    expect(findings("3u", "150n")).toEqual([]);
    expect(findings("{-1*wn}", "{lmin}", "pmos")).toEqual([]);
  });

  it("explains a stored value with an upper-case M before its unit (#1409)", () => {
    const project = emptyProject();
    project.documents[0]!.instances = [
      {
        id: "R1",
        symbolId: "resistor",
        reference: "R1",
        placement: {
          position: { x: 0, y: 0 },
          rotation: 0,
          mirror: "none",
        },
        netlist: {
          binding: { kind: "primitive", deviceClass: "resistor" },
          parameters: { value: "1MΩ" },
        },
      },
    ];
    expect(
      run(project).filter(
        (item) => item.code === "ERC_INVALID_DEVICE_PARAMETER",
      ),
    ).toEqual([
      expect.objectContaining({
        severity: "error",
        primary: expect.objectContaining({ objectId: "R1" }),
        message:
          'Instance R1 parameter value is "1MΩ", which reads as 1 mΩ in SPICE (M is milli): write 1MegΩ for mega or 1mΩ for milli',
      }),
    ]);
  });

  it("names the forms an ideal comparator's levels take (#1306)", () => {
    const project = emptyProject();
    const comparator = {
      id: "X1",
      symbolId: "comparator",
      reference: "X1",
      placement: {
        position: { x: 0, y: 0 },
        rotation: 0 as const,
        mirror: "none" as const,
      },
      netlist: {
        binding: {
          kind: "unresolved-subcircuit" as const,
          name: "icm_ideal_comparator",
        },
        parameters: { vhigh: "VSS", vlow: "{low}", vtransition: "1m" },
      },
    };
    project.documents[0]!.instances = [comparator];
    const findings = () =>
      run(project)
        .filter((item) => item.code === "ERC_INVALID_DEVICE_PARAMETER")
        .map((item) => item.message);
    // Export checks numbers, so neither level takes an expression.
    expect(findings()).toEqual([
      'Instance X1 parameter vhigh is "VSS", which is neither a SPICE number nor VDD',
      'Instance X1 parameter vlow is "{low}", which is not a SPICE number',
    ]);
    comparator.netlist.parameters = {
      vhigh: "vdd",
      vlow: "0",
      vtransition: "1m",
    };
    expect(findings()).toEqual([]);
  });

  it("checks a part bound to a reviewed SKY130 model against that model's parameters", () => {
    // Issue #1274: a SKY130 resistor carries w, l and mult, not value.
    const project = emptyProject();
    project.externalSubcircuitDefinitions = [
      {
        id: "def-res",
        name: "sky130_fd_pr__res_high_po",
        terminals: ["R0", "R1", "B"].map((name) => ({ name })),
        formalParameters: [],
      },
      {
        id: "def-own",
        name: "my_trim",
        terminals: ["A", "B"].map((name) => ({ name })),
        formalParameters: [],
      },
    ] as never;
    const part = (id: string, definitionId: string, parameters: object) => ({
      id,
      symbolId: "resistor",
      placement: {
        position: { x: 0, y: 0 },
        rotation: 0 as const,
        mirror: "none" as const,
      },
      reference: id,
      netlist: {
        binding: { kind: "external-subcircuit" as const, definitionId },
        parameters: parameters as Record<string, string>,
      },
    });
    project.documents[0]!.instances = [
      part("XRA", "def-res", { w: "1", l: "5.5", mult: "1", m: "2" }),
      part("XRB", "def-res", { w: "1", wdith: "2" }),
      part("XRC", "def-own", { trim: "3", value: "1k" }),
    ];

    const parameterFindings = run(project)
      .filter((d) => d.code.endsWith("_DEVICE_PARAMETER"))
      .map((d) => d.message);

    expect(parameterFindings).toEqual([
      "Instance XRB sets unknown parameter wdith (did you mean w?); allowed parameters: w, l, mult, m",
    ]);
  });

  it("reports a model a library outside the sources holds once per Cell, as information, not as missing (#2294)", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    const pdkMos = (id: string, modelType?: string) => ({
      id,
      symbolId: "nmos",
      reference: id,
      placement: {
        position: { x: id === "M1" ? 0 : 200, y: 0 },
        rotation: 0 as const,
        mirror: "none" as const,
      },
      netlist: {
        binding: {
          kind: "model" as const,
          deviceClass: "mos" as const,
          name: "nch_mac",
        },
        parameters: { w: "1u", l: "30n", ad: "1p", nrd: "0.1" },
      },
      importProvenance: {
        kind: "model" as const,
        sourceMasterName: "nch_mac",
        sourceTarget: "model:nch_mac",
        status: "missing" as const,
        ...(modelType ? { modelType } : {}),
      },
    });
    // One typed by its caller, one of unknown type.
    document.instances = [pdkMos("M1", "nmos"), pdkMos("M2")];
    const findings = run(project);
    expect(findings.map(({ code }) => code)).not.toContain("ERC_MISSING_MODEL");
    expect(findings.map(({ code }) => code)).not.toContain(
      "ERC_UNKNOWN_DEVICE_PARAMETER",
    );
    expect(
      findings.filter(
        ({ code }) => code === "ERC_UNVERIFIED_DEVICE_PARAMETERS",
      ),
    ).toEqual([
      expect.objectContaining({
        severity: "info",
        gateEligible: false,
        message: expect.stringContaining(
          "M1 (nch_mac) [nrd] · M2 (nch_mac) [nrd]",
        ),
      }),
    ]);
  });

  it("reports no missing model for an imported part whose target was changed in Canvas", () => {
    const project = emptyProject();
    project.documents[0]!.instances = [
      {
        id: "M1",
        symbolId: "nmos",
        reference: "M1",
        placement: {
          position: { x: 0, y: 0 },
          rotation: 0 as const,
          mirror: "none" as const,
        },
        netlist: {
          binding: { kind: "model", deviceClass: "mos", name: "NMOS" },
          parameters: { w: "1u", l: "150n" },
        },
        importProvenance: {
          kind: "model",
          sourceMasterName: "nch_mac",
          sourceTarget: "model:nch_mac",
          status: "missing",
        },
      },
    ];
    expect(codes(project)).not.toContain("ERC_MISSING_MODEL");
  });

  it("uses only typed binding evidence for missing and unsupported model ERC", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [
      {
        ...instance("I1"),
        importProvenance: {
          kind: "model",
          sourceMasterName: "missing-model",
          sourceTarget: "model:missing-model",
          status: "missing",
        },
      },
    ];
    document.nets = [
      {
        id: "net-1",

        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I1", pinName: "R" },
        ],
      },
    ];

    expect(codes(project)).toContain("ERC_MISSING_MODEL");
    expect(codes(project)).not.toContain("ERC_UNSUPPORTED_MODEL");

    document.instances[0] = {
      ...document.instances[0]!,
      importProvenance: {
        kind: "opaque",
        sourceMasterName: "unsupported-device",
        sourceTarget: "opaque:unsupported-device",
        status: "unsupported",
      },
    };
    document.revision += 1;
    expect(codes(project)).toContain("ERC_UNSUPPORTED_MODEL");
    expect(codes(project)).not.toContain("ERC_MISSING_MODEL");
  });

  it("reports a missing X-call master separately from a missing device model", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [
      {
        ...instance("I1"),
        reference: "XI1",
        netlist: {
          binding: {
            kind: "external-subcircuit",
            definitionId: "external-missing",
          },
          parameters: {},
        },
        importProvenance: {
          kind: "opaque",
          sourceMasterName: "missing_external_master",
          sourceTarget: "external-subcircuit:missing_external_master",
          status: "missing",
        },
      },
    ];
    document.nets = [
      {
        id: "net-1",
        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I1", pinName: "R" },
        ],
      },
    ];

    expect(codes(project)).toContain("ERC_MISSING_EXTERNAL_MASTER");
    expect(codes(project)).not.toContain("ERC_MISSING_MODEL");
  });

  it("diagnoses only persisted imported pin facts that drift from a symbol", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    document.instances = [
      {
        ...instance("I1"),
        reference: "I1",
        netlist: {
          parameters: {},
        },
        importProvenance: {
          kind: "opaque",
          sourceMasterName: "fixture",
          sourceTarget: "fixture:terminal-mapping",
          terminalMapping: [
            { sourcePosition: 0, pinName: "L" },
            { sourcePosition: 1, pinName: "MISSING" },
            { sourcePosition: 2, pinName: "L" },
          ],
        },
      },
    ];
    document.nets = [
      {
        id: "net-1",

        terminals: [
          { instanceId: "I1", pinName: "L" },
          { instanceId: "I1", pinName: "R" },
        ],
      },
    ];
    const mappingDiagnostics = run(project).filter(
      (diagnostic) => diagnostic.code === "ERC_ILLEGAL_PIN_NAME",
    );
    expect(mappingDiagnostics).toHaveLength(2);
    expect(
      mappingDiagnostics.map((diagnostic) => diagnostic.parameters.position),
    ).toEqual([1, 2]);

    document.instances[0] = instance("I1");
    document.revision += 1;
    expect(codes(project)).not.toContain("ERC_ILLEGAL_PIN_NAME");
  });
});

describe("wires of different Nets on one line (#1309)", () => {
  /** Two loose wires: `a` along x = 200 from y = -60 to 10, and `b` drawn
   * through `points`, on a Net of its own unless `sameNet`. */
  function wires(points: { x: number; y: number }[], sameNet = false) {
    const project = emptyProject();
    const document = project.documents[0]!;
    const add = (id: string, path: { x: number; y: number }[]) => {
      const netId = sameNet ? "n-a" : `n-${id}`;
      if (!document.nets.some((net) => net.id === netId))
        document.nets.push({ id: netId, terminals: [] });
      document.junctions.push(
        { id: `${id}-start`, netId, position: path[0]! },
        { id: `${id}-end`, netId, position: path.at(-1)! },
      );
      document.routes.push(
        createRoutePath({
          id,
          netId,
          start: { kind: "junction", junctionId: `${id}-start` },
          end: { kind: "junction", junctionId: `${id}-end` },
          bends: path.slice(1, -1),
          modes: path.slice(1).map(() => "manual" as const),
        }),
      );
    };
    add("a", [
      { x: 200, y: -60 },
      { x: 200, y: 10 },
    ]);
    add("b", points);
    return project;
  }
  const overlaps = (project: CircuitProject) =>
    run(project).filter((item) => item.code === "ERC_OVERLAPPING_NETS");

  it("reports two Nets drawn over a common span, naming both wires", () => {
    // Swapped op-amp inputs: b comes up the same column to y = -10.
    const found = overlaps(
      wires([
        { x: 200, y: 100 },
        { x: 200, y: -10 },
        { x: 220, y: -10 },
      ]),
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      severity: "error",
      primary: expect.objectContaining({ objectId: "a" }),
      parameters: {
        routeId: "a",
        otherRouteId: "b",
        fromX: 200,
        fromY: -10,
        toX: 200,
        toY: 10,
      },
    });
    expect(found[0]!.related[0]).toMatchObject({ objectId: "b" });
  });

  it("stays quiet for a crossing, wires meeting end to end, and one Net", () => {
    expect(
      overlaps(
        wires([
          { x: 150, y: 0 },
          { x: 250, y: 0 },
        ]),
      ),
    ).toEqual([]);
    expect(
      overlaps(
        wires([
          { x: 200, y: 10 },
          { x: 200, y: 60 },
        ]),
      ),
    ).toEqual([]);
    expect(
      overlaps(
        wires(
          [
            { x: 200, y: 100 },
            { x: 200, y: -10 },
          ],
          true,
        ),
      ),
    ).toEqual([]);
  });
});

describe("Nets that reach only gates, bulks and block inputs (#1473)", () => {
  type Document = CircuitProject["documents"][number];
  const placed = (id: string, symbolId: string) => ({
    id,
    reference: id,
    symbolId,
    placement: {
      position: { x: 0, y: 0 },
      rotation: 0 as const,
      mirror: "none" as const,
    },
  });
  /** One Net joining `pins` ("M1.G"), each part drawn with `symbolId`. */
  function lineTo(symbolId: string, pins: readonly string[]): CircuitProject {
    const project = emptyProject();
    const document = project.documents[0]!;
    const terminals = pins.map((pin) => {
      const [instanceId, pinName] = pin.split(".") as [string, string];
      return { instanceId, pinName };
    });
    document.instances = [
      ...new Set(terminals.map((terminal) => terminal.instanceId)),
    ].map((id) => placed(id, symbolId));
    document.nets = [{ id: "net-line", terminals }];
    return project;
  }
  /** Put another part's pin on the line. */
  function join(document: Document, id: string, symbolId: string, pin: string) {
    document.instances.push(placed(id, symbolId));
    document.nets[0]!.terminals.push({ instanceId: id, pinName: pin });
  }
  const undriven = (project: CircuitProject) =>
    run(project).filter((item) => item.code === "ERC_UNDRIVEN_GATE_NET");

  it("warns about a bias line that reaches two gates and nothing else", () => {
    // A local name is not a driver: VB1 is only what the line is called.
    const project = lineTo("nmos", ["M1.G", "M2.G"]);
    project.documents[0]!.connectivityEvidence.push({
      id: "claim-vb1",
      kind: "name-claim",
      netId: "net-line",
      name: "VB1",
      scope: "local",
      owner: { kind: "net-label", annotationId: "label-vb1" },
    });

    expect(undriven(project)).toEqual([
      expect.objectContaining({
        severity: "warning",
        confidence: "high",
        gateEligible: false,
        message: expect.stringMatching(/VB1.*M1\.G, M2\.G/u),
        primary: expect.objectContaining({
          kind: "terminal",
          objectId: "M1:G",
          endpoint: { kind: "terminal", instanceId: "M1", pinName: "G" },
        }),
        related: [
          expect.objectContaining({ kind: "terminal", objectId: "M2:G" }),
          expect.objectContaining({ kind: "net", objectId: "net-line" }),
        ],
        parameters: { netId: "net-line", count: 2 },
      }),
    ]);
    expect(codes(project)).not.toContain("ERC_FLOATING_GATE");
  });

  it.each<[string, (document: Document) => void]>([
    [
      "a Cell Pin",
      (document) =>
        document.netlist!.terminals.push({
          id: "pin-vb",
          name: "VB",
          netId: "net-line",
          direction: "input",
          interfaceInstanceIds: [],
          interfaceAnnotationId: "pin-label-vb",
        }),
    ],
    [
      "a global name",
      (document) =>
        document.connectivityEvidence.push({
          id: "claim-vb",
          kind: "name-claim",
          netId: "net-line",
          name: "VBIAS",
          scope: "global",
          owner: { kind: "net-label", annotationId: "label-vb" },
        }),
    ],
    ["a resistor", (document) => join(document, "R1", "resistor", "1")],
    ["a capacitor", (document) => join(document, "C1", "capacitor", "1")],
    ["a transistor's drain", (document) => join(document, "M3", "nmos", "D")],
  ])("stays quiet once %s reaches the line", (_, connect) => {
    const project = lineTo("nmos", ["M1.G", "M2.G"]);
    connect(project.documents[0]!);
    expect(undriven(project)).toEqual([]);
  });

  // A bulk-driven OTA whose input reaches the bulks alone, and logic inputs.
  it.each([
    ["bodies that only reach each other", "pmos", ["M1.B", "M2.B"]],
    ["logic inputs that nothing drives", "inverter", ["U1.A", "U2.A"]],
  ] as const)("warns about %s", (_, symbolId, pins) => {
    const found = undriven(lineTo(symbolId, pins));
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain(pins.join(", "));
  });

  it("leaves a lone gate to ERC_FLOATING_GATE", () => {
    const diagnostics = run(lineTo("nmos", ["M1.G"])).map((item) => item.code);
    expect(diagnostics).toContain("ERC_FLOATING_GATE");
    expect(diagnostics).not.toContain("ERC_UNDRIVEN_GATE_NET");
  });
});

describe("a Library part bound to an external definition (#1928)", () => {
  /** An op-amp X1 bound to external definition `ota` with `ports`. */
  function boundOpamp(ports: readonly string[]): CircuitProject {
    const project = emptyProject();
    project.externalSubcircuitDefinitions.push({
      id: "ota",
      name: "ota",
      interfaceStatus: "declared",
      formalParameters: [],
      terminals: ports.map((name) => ({
        id: `ota-${name}`,
        name,
        direction: "inout" as const,
      })),
    });
    project.documents[0]!.instances.push({
      id: "X1",
      reference: "X1",
      symbolId: "opamp",
      placement: {
        position: { x: 0, y: 0 },
        rotation: 0 as const,
        mirror: "none" as const,
      },
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "ota" },
        parameters: {},
      },
    });
    return project;
  }

  it("meets the definition's ports by name, and reports those that do not fit", () => {
    expect(
      codes(boundOpamp(["out", "VSS", "in-", "VDD", "in+"])),
    ).not.toContain("ERC_PORT_NAME_MISMATCH");
    // Ports named as netlists usually name them fit too (#2350).
    expect(codes(boundOpamp(["VIP", "VIN", "VOUT"]))).not.toContain(
      "ERC_PORT_NAME_MISMATCH",
    );
    expect(
      run(boundOpamp(["A", "B", "OUT"])).find(
        (item) => item.code === "ERC_PORT_NAME_MISMATCH",
      )?.message,
    ).toContain(
      "External subcircuit ota does not fit the opamp: it has no Pins IN+ and IN-",
    );
  });

  it("checks a T-coil bound to a definition by its own Pins, as any part whose call goes to a generated body", () => {
    const tcoil = (ports: readonly string[]) => {
      const project = boundOpamp(ports);
      project.documents[0]!.instances[0]!.symbolId = "tcoil";
      return project;
    };
    expect(codes(tcoil(["3", "2", "1"]))).not.toContain(
      "ERC_PORT_NAME_MISMATCH",
    );
    // A and B are its ends 1 and 2 by their usual names (#2855).
    expect(codes(tcoil(["a", "b", "ct"]))).not.toContain(
      "ERC_PORT_NAME_MISMATCH",
    );
    expect(
      run(tcoil(["x", "y", "z"])).find(
        (item) => item.code === "ERC_PORT_NAME_MISMATCH",
      )?.message,
    ).toContain(
      "External subcircuit ota does not fit the tcoil: it has no Pins 1, 2 and 3",
    );
  });

  it("leaves a Circuit Component that takes the op-amp's symbol id to its own mapping", () => {
    // A Gallery LDO's error amplifier: its artwork maps IN+, IN- and OUT to
    // VIP, VIN and VOUT of the definition it is drawn over.
    const project = boundOpamp(["VDD", "VSS", "VIP", "VIN", "VOUT"]);
    project.componentDefinitions = [
      {
        symbol: {
          schemaVersion: 1,
          id: "opamp",
          name: "Operational Amplifier",
          viewBox: { x: -40, y: -30, width: 80, height: 60 },
          pins: (
            [
              ["IN+", -40, 10, "west", "non-inverting-input"],
              ["IN-", -40, -10, "west", "inverting-input"],
              ["OUT", 30, 0, "east", "output"],
            ] as const
          ).map(([name, x, y, direction, role]) => ({
            name,
            at: { x, y },
            direction,
            role,
            presentation: { leadLength: 10, visibility: "visible" as const },
          })),
          primitives: [],
          variants: [],
        },
        circuitBinding: {
          definitionId: "ota",
          terminals: [
            { terminalId: "ota-VDD", supply: "VDD" },
            { terminalId: "ota-VSS", supply: "VSS" },
            { terminalId: "ota-VIP", pinName: "IN+" },
            { terminalId: "ota-VIN", pinName: "IN-" },
            { terminalId: "ota-VOUT", pinName: "OUT" },
          ],
        },
      },
    ];
    expect(codes(project)).not.toContain("ERC_PORT_NAME_MISMATCH");
  });

  it("checks a comparator naming the Project's comparator as export binds it", () => {
    // An older comparator names `comparator`; the Project's definition of it
    // is reached by Pin name, never by position.
    const retargeted = (ports: readonly string[]) => {
      const project = boundOpamp(ports);
      project.externalSubcircuitDefinitions[0]!.name = "comparator";
      const comparator = project.documents[0]!.instances[0]!;
      comparator.symbolId = "comparator";
      comparator.netlist!.binding = {
        kind: "unresolved-subcircuit",
        name: "comparator",
      };
      return project;
    };
    expect(codes(retargeted(["OUT", "IN-", "IN+"]))).not.toContain(
      "ERC_PORT_NAME_MISMATCH",
    );
    expect(
      run(retargeted(["A", "B", "Y"])).find(
        (item) => item.code === "ERC_PORT_NAME_MISMATCH",
      )?.message,
    ).toContain(
      "External subcircuit comparator does not fit the comparator: it has no Pins IN+, IN- and OUT",
    );
  });
});

describe("common Gallery wiring mistakes (#2557)", () => {
  type Document = CircuitProject["documents"][number];
  const placed = (id: string, symbolId: string, x = 0, y = 0) => ({
    id,
    reference: id,
    symbolId,
    placement: {
      position: { x, y },
      rotation: 0 as const,
      mirror: "none" as const,
    },
  });
  const net = (id: string, ...terminals: string[]) => ({
    id,
    terminals: terminals.map((terminal) => {
      const [instanceId, pinName] = terminal.split(".") as [string, string];
      return { instanceId, pinName };
    }),
  });
  const found = (project: CircuitProject, code: string) =>
    run(project).filter((item) => item.code === code);

  describe("a Cell Pin its Cell does not connect", () => {
    function cellPin(): { project: CircuitProject; document: Document } {
      const project = emptyProject();
      const document = project.documents[0]!;
      document.instances.push(placed("P1", "port"), placed("R1", "resistor"));
      document.nets.push(net("net-in", "P1.P"), net("net-r", "R1.1", "R1.2"));
      document.netlist!.terminals.push({
        id: "pin-in",
        name: "IN",
        netId: "net-in",
        direction: "input",
        interfaceInstanceIds: ["P1"],
      });
      return { project, document };
    }

    it("warns about a Port whose Net reaches no other part", () => {
      const { project } = cellPin();
      expect(found(project, "ERC_UNCONNECTED_CELL_PIN")).toEqual([
        expect.objectContaining({
          id: "erc:unconnected-cell-pin:doc:pin-in",
          severity: "warning",
          confidence: "high",
          gateEligible: false,
          message: expect.stringContaining(
            "Cell Pin IN is connected to nothing in this Cell",
          ),
          primary: expect.objectContaining({
            kind: "instance",
            objectId: "P1",
          }),
          parameters: { terminalId: "pin-in", name: "IN", netId: "net-in" },
        }),
      ]);
      // The Port's own pin is a formal boundary: no second, generic finding.
      expect(codes(project)).not.toContain("ERC_UNCONNECTED_PIN");
    });

    it.each<[string, (document: Document) => void]>([
      [
        "a part's pin",
        (document) => {
          document.nets[0]!.terminals.push({ instanceId: "R1", pinName: "1" });
          document.nets[1]!.terminals.shift();
        },
      ],
      [
        "a supply",
        (document) =>
          document.connectivityEvidence.push({
            id: "claim-vdd",
            kind: "name-claim",
            netId: "net-in",
            name: "VDD",
            scope: "global",
            powerDomain: "vdd",
            owner: { kind: "power-marker", objectId: "P1" },
          }),
      ],
    ])("stays quiet once the Pin reaches %s", (_, connect) => {
      const { project, document } = cellPin();
      connect(document);
      expect(found(project, "ERC_UNCONNECTED_CELL_PIN")).toEqual([]);
    });
  });

  it("names a supply marker drawn on a wire it is not joined to", () => {
    const project = emptyProject();
    const document = project.documents[0]!;
    // The marker's pin lands at (0, 0), on the middle of the supply wire.
    const at = resolver.resolve("vdd-port")!.definition.pins[0]!.at;
    document.instances.push(placed("VDD1", "vdd-port", -at.x, -at.y));
    document.nets.push(net("vdd", "VDD1.P"), net("rail"));
    document.connectivityEvidence.push({
      id: "claim-vdd",
      kind: "name-claim",
      netId: "vdd",
      name: "VDD",
      scope: "global",
      powerDomain: "vdd",
      owner: { kind: "power-marker", objectId: "VDD1" },
    });
    document.junctions.push(
      { id: "left", netId: "rail", position: { x: -50, y: 0 } },
      { id: "right", netId: "rail", position: { x: 50, y: 0 } },
    );
    document.routes.push(
      createRoutePath({
        id: "rail-wire",
        netId: "rail",
        start: { kind: "junction", junctionId: "left" },
        end: { kind: "junction", junctionId: "right" },
        bends: [],
        modes: ["manual"],
      }),
    );
    expect(found(project, "ERC_TOUCHING_NOT_CONNECTED")).toEqual([
      expect.objectContaining({
        severity: "warning",
        message:
          "Supply marker VDD1 sits on a wire of Net rail without being joined to it, so that wire does not get its supply; join the marker's pin to the wire",
        primary: expect.objectContaining({ objectId: "VDD1:P" }),
        parameters: expect.objectContaining({ routeId: "rail-wire" }),
      }),
    ]);
  });

  describe("Net names that differ only by look-alike characters", () => {
    function named(...names: string[]): CircuitProject {
      const project = emptyProject();
      const document = project.documents[0]!;
      names.forEach((name, index) => {
        document.instances.push(placed(`R${index}`, "resistor", index * 100));
        document.nets.push(net(`net-${index}`, `R${index}.1`, `R${index}.2`));
        document.connectivityEvidence.push({
          id: `claim-${index}`,
          kind: "name-claim",
          netId: `net-${index}`,
          name,
          scope: "local",
          owner: { kind: "net-label", annotationId: `label-${index}` },
        });
      });
      return project;
    }

    it.each([
      ["X0", "XO"],
      ["V1", "Vl"],
      ["CLK1", "CLKI"],
    ])("warns about %s beside %s", (first, second) => {
      const findings = found(named(first, second), "ERC_LOOKALIKE_NET_NAMES");
      expect(findings).toEqual([
        expect.objectContaining({
          severity: "warning",
          confidence: "high",
          gateEligible: false,
          message: expect.stringContaining(
            "differ only by look-alike characters",
          ),
          parameters: expect.objectContaining({ count: 2 }),
        }),
      ]);
      expect(findings[0]!.message).toContain(first);
      expect(findings[0]!.message).toContain(second);
    });

    it("stays quiet for distinct names and for one name in two cases", () => {
      expect(
        found(named("VIN", "VLN", "OUT", "VOUT"), "ERC_LOOKALIKE_NET_NAMES"),
      ).toEqual([]);
      // Names that differ only by case are one Logical Net already.
      expect(found(named("out", "OUT"), "ERC_LOOKALIKE_NET_NAMES")).toEqual([]);
    });
  });

  describe("two voltage-forcing outputs on one Net", () => {
    function forced(
      parts: readonly (readonly [string, string])[],
      nets: readonly (readonly string[])[],
    ): CircuitProject {
      const project = emptyProject();
      const document = project.documents[0]!;
      parts.forEach(([id, symbolId], index) =>
        document.instances.push(placed(id, symbolId, index * 200)),
      );
      nets.forEach(([id, ...pins]) => document.nets.push(net(id!, ...pins)));
      document.instances.push(placed("G1", "ground", 0, 300));
      document.nets
        .find((item) => item.id === "gnd")
        ?.terminals.push({
          instanceId: "G1",
          pinName: "0",
        });
      document.connectivityEvidence.push({
        id: "claim-gnd",
        kind: "name-claim",
        netId: "gnd",
        name: "0",
        scope: "global",
        powerDomain: "ground",
        owner: { kind: "power-marker", objectId: "G1" },
      });
      return project;
    }
    const conflicts = (project: CircuitProject) =>
      found(project, "ERC_CONFLICTING_VOLTAGE_OUTPUTS");

    it("warns about two ideal sources across one pair of Nets", () => {
      const project = forced(
        [
          ["V1", "voltage-source"],
          ["V2", "voltage-source"],
        ],
        [
          ["out", "V1.+", "V2.+"],
          ["gnd", "V1.-", "V2.-"],
        ],
      );
      expect(conflicts(project)).toEqual([
        expect.objectContaining({
          severity: "warning",
          confidence: "high",
          gateEligible: false,
          message: expect.stringMatching(
            /^2 voltage outputs \(V1, V2\) force the voltage of Net out from ground/u,
          ),
          primary: expect.objectContaining({ objectId: "V1:+" }),
          parameters: { netId: "out", count: 2 },
        }),
      ]);
    });

    it("warns about an op-amp output and an inverter output on one Net", () => {
      const project = forced(
        [
          ["U1", "opamp"],
          ["U2", "inverter"],
        ],
        [["out", "U1.OUT", "U2.Y"], ["gnd"]],
      );
      expect(conflicts(project)).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("(U1.OUT, U2.Y)"),
        }),
      ]);
    });

    it("stays quiet for sources in series, one output and a transconductor", () => {
      expect(
        conflicts(
          forced(
            [
              ["V1", "voltage-source"],
              ["V2", "voltage-source"],
            ],
            [
              ["top", "V1.+"],
              ["mid", "V1.-", "V2.+"],
              ["gnd", "V2.-"],
            ],
          ),
        ),
      ).toEqual([]);
      expect(
        conflicts(
          forced(
            [
              ["U1", "opamp"],
              ["G2", "transconductance"],
              ["V1", "voltage-source"],
            ],
            [
              ["out", "U1.OUT", "G2.Y"],
              ["in", "V1.+", "U1.IN+"],
              ["gnd", "V1.-"],
            ],
          ),
        ),
      ).toEqual([]);
    });
  });

  describe("fully differential op-amp positive feedback (#2568)", () => {
    function diffAmp(
      parts: readonly (readonly [string, string])[],
      nets: readonly (readonly string[])[],
    ): CircuitProject {
      const project = emptyProject();
      const document = project.documents[0]!;
      parts.forEach(([id, symbolId], index) =>
        document.instances.push(placed(id, symbolId, index * 200)),
      );
      nets.forEach(([id, ...pins]) => document.nets.push(net(id!, ...pins)));
      return project;
    }
    const positiveFeedback = (project: CircuitProject) =>
      found(project, "ERC_OPAMP_POSITIVE_FEEDBACK");

    it("warns when straight-across passives connect same-sign outputs to inputs", () => {
      const project = diffAmp(
        [
          ["U1", "opamp-differential-wide"],
          ["R1", "resistor"],
          ["C1", "capacitor"],
        ],
        [
          ["vinp", "U1.IN+", "R1.1"],
          ["vop", "U1.OUT+", "R1.2"],
          ["vinn", "U1.IN-", "C1.1"],
          ["von", "U1.OUT-", "C1.2"],
        ],
      );
      expect(positiveFeedback(project)).toEqual([
        expect.objectContaining({
          severity: "warning",
          confidence: "high",
          gateEligible: false,
          primary: expect.objectContaining({ objectId: "U1" }),
          message: expect.stringMatching(
            /U1.*OUT\+ to IN\+ through R1.*OUT- to IN- through C1.*positive feedback/u,
          ),
          parameters: {
            instanceId: "U1",
            pairs: "OUT+->IN+,OUT-->IN-",
          },
        }),
      ]);
    });

    it("warns on direct wire or switch same-sign feedback", () => {
      const direct = diffAmp(
        [["U1", "opamp-differential"]],
        [["fb", "U1.OUT+", "U1.IN+"]],
      );
      expect(positiveFeedback(direct)).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("OUT+ directly to IN+"),
          parameters: { instanceId: "U1", pairs: "OUT+->IN+" },
        }),
      ]);

      const switched = diffAmp(
        [
          ["U1", "opamp-differential"],
          ["S1", "ideal-switch"],
        ],
        [
          ["vinn", "U1.IN-", "S1.1"],
          ["von", "U1.OUT-", "S1.2"],
        ],
      );
      expect(positiveFeedback(switched)).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("OUT- to IN- through S1"),
          parameters: { instanceId: "U1", pairs: "OUT-->IN-" },
        }),
      ]);

      // 2-hop series RC and 3-hop switched-capacitor positive feedback
      const seriesRc = diffAmp(
        [
          ["U1", "opamp-differential-wide"],
          ["R1", "resistor"],
          ["C1", "capacitor"],
        ],
        [
          ["vop", "U1.OUT+", "R1.1"],
          ["mid", "R1.2", "C1.1"],
          ["vinp", "C1.2", "U1.IN+"],
        ],
      );
      expect(positiveFeedback(seriesRc)).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("OUT+ to IN+ through C1, R1"),
          parameters: { instanceId: "U1", pairs: "OUT+->IN+" },
        }),
      ]);

      const switchedCap = diffAmp(
        [
          ["U1", "opamp-differential"],
          ["S1", "ideal-switch"],
          ["C1", "capacitor"],
          ["S2", "ideal-switch"],
        ],
        [
          ["vop", "U1.OUT+", "S1.1"],
          ["n1", "S1.2", "C1.1"],
          ["n2", "C1.2", "S2.1"],
          ["vinp", "S2.2", "U1.IN+"],
        ],
      );
      expect(positiveFeedback(switchedCap)).toEqual([
        expect.objectContaining({
          parameters: { instanceId: "U1", pairs: "OUT+->IN+" },
        }),
      ]);
    });

    it("stays quiet for negative feedback, mixed bridges, fixed inputs, choppers, voltmeters, and Cell-bound op-amps", () => {
      const groundClaim = (project: CircuitProject) => {
        project.documents[0]!.connectivityEvidence.push({
          id: "claim-gnd",
          kind: "name-claim",
          netId: "gnd",
          name: "0",
          scope: "global",
          powerDomain: "ground",
          owner: { kind: "power-marker", objectId: "G1" },
        });
        return project;
      };

      // Negative feedback (crossed outputs or crossed wires)
      expect(
        positiveFeedback(
          diffAmp(
            [
              ["U1", "opamp-differential-crossed"],
              ["R1", "resistor"],
              ["R2", "resistor"],
            ],
            [
              ["vinn", "U1.IN-", "R1.1"],
              ["vop", "U1.OUT+", "R1.2"],
              ["vinp", "U1.IN+", "R2.1"],
              ["von", "U1.OUT-", "R2.2"],
            ],
          ),
        ),
      ).toEqual([]);

      // Mixed positive + negative feedback (single-hop or multi-hop negative)
      expect(
        positiveFeedback(
          diffAmp(
            [
              ["U1", "opamp-differential"],
              ["Rpos", "resistor"],
              ["Rneg", "resistor"],
            ],
            [
              ["vinp", "U1.IN+", "Rpos.1"],
              ["vinn", "U1.IN-", "Rneg.1"],
              ["vop", "U1.OUT+", "Rpos.2", "Rneg.2"],
            ],
          ),
        ),
      ).toEqual([]);

      expect(
        positiveFeedback(
          diffAmp(
            [
              ["U1", "opamp-differential"],
              ["Cn", "capacitor"],
              ["R1", "resistor"],
              ["C1", "capacitor"],
            ],
            [
              ["vinp", "U1.IN+", "Cn.1"],
              ["vop", "U1.OUT+", "Cn.2", "R1.1"],
              ["mid", "R1.2", "C1.1"],
              ["vinn", "C1.2", "U1.IN-"],
            ],
          ),
        ),
      ).toEqual([]);

      // Load resistor to an input fixed to ground, a voltage source, stacked
      // voltage sources, or a floating differential source across IN+/IN-.
      const toGround = groundClaim(
        diffAmp(
          [
            ["U1", "opamp-differential"],
            ["RL", "resistor"],
            ["G1", "ground"],
          ],
          [
            ["gnd", "G1.0", "U1.IN+", "RL.1"],
            ["vop", "U1.OUT+", "RL.2"],
          ],
        ),
      );
      expect(positiveFeedback(toGround)).toEqual([]);

      const toSource = groundClaim(
        diffAmp(
          [
            ["U1", "opamp-differential"],
            ["RL", "resistor"],
            ["V1", "voltage-source"],
            ["G1", "ground"],
          ],
          [
            ["gnd", "G1.0", "V1.-"],
            ["vinp", "V1.+", "U1.IN+", "RL.1"],
            ["vop", "U1.OUT+", "RL.2"],
          ],
        ),
      );
      expect(positiveFeedback(toSource)).toEqual([]);

      const toStackedSource = groundClaim(
        diffAmp(
          [
            ["U1", "opamp-differential"],
            ["RL", "resistor"],
            ["Vcm", "voltage-source"],
            ["Vdm", "voltage-source"],
            ["G1", "ground"],
          ],
          [
            ["gnd", "G1.0", "Vcm.-"],
            ["mid", "Vcm.+", "Vdm.-"],
            ["vinp", "Vdm.+", "U1.IN+", "RL.1"],
            ["vop", "U1.OUT+", "RL.2"],
          ],
        ),
      );
      expect(positiveFeedback(toStackedSource)).toEqual([]);

      const toFloatingDiffSource = diffAmp(
        [
          ["U1", "opamp-differential"],
          ["RL", "resistor"],
          ["Vdiff", "voltage-source"],
        ],
        [
          ["vinp", "Vdiff.+", "U1.IN+", "RL.1"],
          ["vinn", "Vdiff.-", "U1.IN-"],
          ["vop", "U1.OUT+", "RL.2"],
        ],
      );
      expect(positiveFeedback(toFloatingDiffSource)).toEqual([]);

      // Chopper INP/INN are not a 2-pin passive bridge
      expect(
        positiveFeedback(
          diffAmp(
            [
              ["U1", "opamp-differential"],
              ["CH1", "chopper"],
            ],
            [
              ["vinp", "U1.IN+", "CH1.INP"],
              ["vop", "U1.OUT+", "CH1.INN"],
            ],
          ),
        ),
      ).toEqual([]);

      // Voltmeter across OUT+ and IN+ is not feedback
      expect(
        positiveFeedback(
          diffAmp(
            [
              ["U1", "opamp-differential"],
              ["VM1", "voltmeter"],
            ],
            [
              ["vinp", "U1.IN+", "VM1.+"],
              ["vop", "U1.OUT+", "VM1.-"],
            ],
          ),
        ),
      ).toEqual([]);

      // Cell-bound differential op-amp is skipped
      const bound = diffAmp(
        [
          ["U1", "opamp-differential"],
          ["R1", "resistor"],
        ],
        [
          ["vinp", "U1.IN+", "R1.1"],
          ["vop", "U1.OUT+", "R1.2"],
        ],
      );
      bound.documents[0]!.instances[0]!.netlist = {
        parameters: {},
        binding: { kind: "subcircuit", childDocumentId: "ota-child" },
      };
      expect(positiveFeedback(bound)).toEqual([]);
    });
  });
});

describe("switch-based circuits (#2604)", () => {
  type Document = CircuitProject["documents"][number];
  const placed = (id: string, symbolId: string, x = 0) => ({
    id,
    reference: id,
    symbolId,
    placement: {
      position: { x, y: 0 },
      rotation: 0 as const,
      mirror: "none" as const,
    },
  });
  const net = (id: string, ...terminals: string[]) => ({
    id,
    terminals: terminals.map((terminal) => {
      const [instanceId, pinName] = terminal.split(".") as [string, string];
      return { instanceId, pinName };
    }),
  });
  /** A circuit of parts and Nets, with Net gnd as ground when drawn. */
  function circuit(
    parts: readonly (readonly [string, string])[],
    nets: readonly (readonly string[])[],
  ): { project: CircuitProject; document: Document } {
    const project = emptyProject();
    const document = project.documents[0]!;
    parts.forEach(([id, symbolId], index) =>
      document.instances.push(placed(id, symbolId, index * 200)),
    );
    nets.forEach(([id, ...pins]) => document.nets.push(net(id!, ...pins)));
    if (document.nets.some((item) => item.id === "gnd")) {
      document.instances.push(placed("G1", "ground", -200));
      document.nets
        .find((item) => item.id === "gnd")!
        .terminals.push({ instanceId: "G1", pinName: "0" });
      document.connectivityEvidence.push({
        id: "claim-gnd",
        kind: "name-claim",
        netId: "gnd",
        name: "0",
        scope: "global",
        powerDomain: "ground",
        owner: { kind: "power-marker", objectId: "G1" },
      });
    }
    return { project, document };
  }
  /** Name a Net with a Net Label, as a clock box's φ1 is. */
  function nameNet(document: Document, netId: string, name: string) {
    document.annotations.push({
      id: `label-${netId}`,
      kind: "net-label",
      binding: { kind: "net-name", netId },
      netId,
      anchor: { kind: "free", position: { x: 0, y: 0 } },
      alignment: "start",
      rotation: 0,
      locked: false,
    });
    document.connectivityEvidence.push({
      id: `claim-${netId}`,
      kind: "name-claim",
      netId,
      name,
      scope: "local",
      owner: { kind: "net-label", annotationId: `label-${netId}` },
    });
  }
  /** Write a clock phase on a switch's name label. */
  function clock(document: Document, instanceId: string, phase: string) {
    document.annotations.push({
      id: `phase-${instanceId}`,
      kind: "instance-label",
      anchor: {
        kind: "object",
        objectId: instanceId,
        localOffset: { x: 20, y: 0 },
        fallbackPosition: { x: 20, y: 0 },
      },
      content: { runs: [{ kind: "text", value: phase }] },
      alignment: "start",
      rotation: 0,
      locked: false,
    });
  }
  const found = (project: CircuitProject, code: string) =>
    run(project).filter((item) => item.code === code);

  describe("a switch clock only a DC source sets", () => {
    function clockBox(waveform?: string) {
      const built = circuit(
        [
          ["S1", "ideal-switch"],
          ["S2", "externally-controlled-switch"],
          ["V1", "voltage-source"],
        ],
        [
          ["phi", "V1.+", "S2.CTRL"],
          ["gnd", "V1.-", "S1.2", "S2.N"],
          ["a", "S1.1", "S2.P"],
        ],
      );
      nameNet(built.document, "phi", "PHI1");
      clock(built.document, "S1", "PHI1");
      built.document.instances.find((item) => item.id === "V1")!.netlist = {
        parameters: { dc: "1", ...(waveform ? { waveform } : {}) },
      };
      return built.project;
    }

    it("warns about a phase Net held by a DC source", () => {
      expect(found(clockBox(), "ERC_SWITCH_CLOCK_DC")).toEqual([
        expect.objectContaining({
          severity: "warning",
          gateEligible: false,
          message: expect.stringMatching(
            /^Clock PHI1 of switches S1 and S2 is set only by DC source V1, so they never toggle/u,
          ),
          primary: expect.objectContaining({ objectId: "V1" }),
          parameters: { netId: "phi", sourceInstanceId: "V1", count: 2 },
        }),
      ]);
    });

    it("stays quiet for a PULSE clock", () => {
      expect(found(clockBox("pulse"), "ERC_SWITCH_CLOCK_DC")).toEqual([]);
    });
  });

  describe("a switch left on its own name beside phased ones", () => {
    function mixed(firstPhase: string, secondPhase?: string) {
      const built = circuit(
        [
          ["S1", "ideal-switch"],
          ["S2", "ideal-switch"],
          ["C1", "capacitor"],
        ],
        [
          ["a", "S1.1", "C1.1"],
          ["b", "S1.2", "S2.1"],
          ["gnd", "S2.2", "C1.2"],
        ],
      );
      clock(built.document, "S1", firstPhase);
      if (secondPhase) clock(built.document, "S2", secondPhase);
      return built.project;
    }

    it("warns about the switch the netlist gives a clock pin of its own", () => {
      expect(found(mixed("PHI1"), "ERC_SWITCH_CLOCKED_BY_OWN_NAME")).toEqual([
        expect.objectContaining({
          message: expect.stringMatching(
            /^Switch S2 shows its own name, so it is clocked by a phase S2 of its own, while the Cell's other switches read phase PHI1/u,
          ),
          primary: expect.objectContaining({ objectId: "S2" }),
        }),
      ]);
    });

    it("stays quiet when every switch is phased or phases follow switch names", () => {
      expect(
        found(mixed("PHI1", "PHI2"), "ERC_SWITCH_CLOCKED_BY_OWN_NAME"),
      ).toEqual([]);
      expect(found(mixed("S1"), "ERC_SWITCH_CLOCKED_BY_OWN_NAME")).toEqual([]);
      expect(
        found(
          circuit(
            [["S1", "ideal-switch"]],
            [
              ["a", "S1.1"],
              ["b", "S1.2"],
            ],
          ).project,
          "ERC_SWITCH_CLOCKED_BY_OWN_NAME",
        ),
      ).toEqual([]);
    });
  });

  describe("shorted and parallel switches", () => {
    it("warns about a CTRL switch whose switched pins share a Net", () => {
      const { project } = circuit(
        [["S1", "externally-controlled-switch"]],
        [
          ["a", "S1.P", "S1.N"],
          ["c", "S1.CTRL"],
        ],
      );
      expect(found(project, "ERC_SHORTED_DEVICE")).toEqual([
        expect.objectContaining({
          message:
            "S1's switched pins P and N are on one Net, so the switch is shorted",
          parameters: { instanceId: "S1", netId: "a" },
        }),
      ]);
    });

    function parallel(second: string, secondPhase: string) {
      const built = circuit(
        [
          ["S1", "ideal-switch"],
          ["S2", "ideal-switch"],
        ],
        [
          ["a", "S1.1", ...(second === "a-b" ? ["S2.1"] : [])],
          ["b", "S1.2", ...(second === "a-b" ? ["S2.2"] : ["S2.1"])],
          ...(second === "a-b" ? [] : [["c", "S2.2"]]),
        ],
      );
      clock(built.document, "S1", "PHI1");
      clock(built.document, "S2", secondPhase);
      return built.project;
    }

    it("warns about duplicate switches and switches across one pair on two clocks", () => {
      expect(found(parallel("a-b", "PHI1"), "ERC_PARALLEL_SWITCHES")).toEqual([
        expect.objectContaining({
          message: expect.stringMatching(
            /^Switches S1 and S2 join the same two Nets on the same clock PHI1, so all but one are duplicates/u,
          ),
          parameters: {
            netId: "a",
            otherNetId: "b",
            count: 2,
            sameClock: true,
          },
        }),
      ]);
      expect(found(parallel("a-b", "PHI2"), "ERC_PARALLEL_SWITCHES")).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("on clocks PHI1 and PHI2"),
          parameters: expect.objectContaining({ sameClock: false }),
        }),
      ]);
    });

    it("stays quiet for switches in series and a CTRL switch across two Nets", () => {
      expect(found(parallel("b-c", "PHI1"), "ERC_PARALLEL_SWITCHES")).toEqual(
        [],
      );
      const { project } = circuit(
        [["S1", "externally-controlled-switch"]],
        [
          ["a", "S1.P"],
          ["b", "S1.N"],
          ["c", "S1.CTRL"],
        ],
      );
      expect(found(project, "ERC_SHORTED_DEVICE")).toEqual([]);
    });
  });

  describe("a switched-capacitor node with no DC path", () => {
    // An op-amp's inputs held by capacitors, joined only to each other by a
    // reset switch: no phase gives them a DC level (a comparator's front end).
    function frontEnd(resetToGround: boolean) {
      return circuit(
        [
          ["U1", "opamp"],
          ["C1", "capacitor"],
          ["C2", "capacitor"],
          ["S1", "ideal-switch"],
          ["S2", "ideal-switch"],
        ],
        [
          ["inp", "U1.IN+", "C1.1", "S1.1"],
          ["inn", "U1.IN-", "C2.1", "S1.2", ...(resetToGround ? ["S2.1"] : [])],
          ["out", "U1.OUT", "C1.2", "C2.2"],
          ...(resetToGround ? [["gnd", "S2.2"]] : [["x", "S2.1", "S2.2"]]),
        ],
      );
    }

    it("warns about the Nets a reset switch joins only to each other", () => {
      expect(found(frontEnd(false).project, "ERC_NO_DC_PATH")).toEqual([
        expect.objectContaining({
          severity: "warning",
          gateEligible: false,
          message: expect.stringMatching(
            /^2 Nets have no DC path in any phase: they reach only capacitors, switches and inputs \(C1\.1, C2\.1, S1\.1, S1\.2, U1\.IN-, U1\.IN\+\)/u,
          ),
          parameters: { netId: "inn", count: 2 },
        }),
      ]);
    });

    it("stays quiet once a switch reaches ground or a Net is a Cell Pin", () => {
      expect(found(frontEnd(true).project, "ERC_NO_DC_PATH")).toEqual([]);
      const { project, document } = frontEnd(false);
      document.instances.push(placed("P1", "port"));
      document.nets
        .find((item) => item.id === "inp")!
        .terminals.push({ instanceId: "P1", pinName: "P" });
      document.netlist!.terminals.push({
        id: "pin-inp",
        name: "INP",
        netId: "inp",
        direction: "input",
        interfaceInstanceIds: ["P1"],
      });
      expect(found(project, "ERC_NO_DC_PATH")).toEqual([]);
    });
  });
});
