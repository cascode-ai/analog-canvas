import { createEmptyProject, createRoutePath } from "@icm/model";
import type { Prepared, Run } from "@icm/simulation-service/contract";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { describe, expect, it } from "vitest";
import {
  extractOperatingPointOverlay,
  inferMosOperatingRegion,
} from "./operating-point-overlay";

const resolver = new InMemorySymbolResolver(builtInSymbols);

describe("operating-point-overlay (#2693)", () => {
  it("infers cut-off, triode, and saturation regions for NMOS, BSIM4 PMOS, and depletion MOSFETs with NaN guards", () => {
    expect(inferMosOperatingRegion({ vgsV: 0.2, vthV: 0.5, vdsV: 1.0 })).toBe(
      "cut-off",
    );
    expect(
      inferMosOperatingRegion({ vgsV: 1.2, vthV: 0.5, vdsV: 0.2, vdsatV: 0.6 }),
    ).toBe("triode");
    expect(
      inferMosOperatingRegion({ vgsV: 1.2, vthV: 0.5, vdsV: 1.0, vdsatV: 0.6 }),
    ).toBe("saturation");
    // BSIM4 PMOS reports Vgs < 0, Vds < 0, and positive |Vth| > 0
    expect(
      inferMosOperatingRegion({
        polarity: "pmos",
        vgsV: -1.1,
        vthV: 0.5,
        vdsV: -0.9,
        vdsatV: 0.5,
      }),
    ).toBe("saturation");
    expect(
      inferMosOperatingRegion({
        polarity: "pmos",
        vgsV: -0.2,
        vthV: 0.5,
        vdsV: -0.9,
      }),
    ).toBe("cut-off");
    // Depletion-mode NMOS (Vth < 0) conducting at Vgs = 0
    expect(
      inferMosOperatingRegion({
        polarity: "nmos",
        vgsV: 0,
        vthV: -0.8,
        vdsV: 1.2,
      }),
    ).toBe("saturation");
    // NaN inputs never fabricate a region
    expect(
      inferMosOperatingRegion({ vgsV: Number.NaN, vthV: 0.5, vdsV: 1.0 }),
    ).toBeUndefined();
    expect(
      inferMosOperatingRegion({ vgsV: 1.2, vthV: 0.5, vdsV: Number.NaN }),
    ).toBeUndefined();
  });

  it("maps .op node voltages (including bare node names), compiled deviceOperatingPoints, and isolates hierarchical occurrences without mutating the schematic", () => {
    const project = createEmptyProject("op-test", "OP Test");
    const doc = project.documents[0]!;
    doc.instances.push({
      id: "inst-m1",
      reference: "M1",
      symbolId: "nmos",
      placement: { position: { x: 200, y: 200 }, rotation: 0, mirror: "none" },
    });
    doc.nets.push(
      { id: "net-out", terminals: [{ instanceId: "inst-m1", pinName: "D" }] },
      { id: "net-in", terminals: [{ instanceId: "inst-m1", pinName: "G" }] },
    );
    doc.junctions.push({
      id: "j-out",
      netId: "net-out",
      position: { x: 240, y: 140 },
      role: "branch",
    });
    doc.routes.push(
      createRoutePath({
        id: "r-out",
        netId: "net-out",
        start: { kind: "terminal", instanceId: "inst-m1", pinName: "D" },
        end: { kind: "junction", junctionId: "j-out" },
        bends: [],
        modes: ["manual"],
      }),
    );
    const snapshotBefore = JSON.stringify(doc);

    const run = {
      id: "run-op-1",
      state: "finished",
      result: {
        data: {
          schemaVersion: 1,
          analyses: [
            {
              analysis: "op",
              plotName: "Operating Point",
              probes: [
                // Bare node name `out` (default `.op` rawfile without `v(...)`)
                { name: "out", quantity: "voltage", unit: "V", value: 0.912 },
                { name: "v(in)", quantity: "voltage", unit: "V", value: 0.75 },
                {
                  name: "@m1[id]",
                  quantity: "current",
                  unit: "A",
                  value: 120e-6,
                },
                {
                  name: "@m1[vgs]",
                  quantity: "voltage",
                  unit: "V",
                  value: 0.75,
                },
                {
                  name: "@m1[vds]",
                  quantity: "voltage",
                  unit: "V",
                  value: 0.912,
                },
                {
                  name: "@m1[vth]",
                  quantity: "voltage",
                  unit: "V",
                  value: 0.45,
                },
                {
                  name: "@m1[vdsat]",
                  quantity: "voltage",
                  unit: "V",
                  value: 0.25,
                },
                {
                  name: "@m1[gm]",
                  quantity: "conductance",
                  unit: "S",
                  value: 1.4e-3,
                },
                // Sibling subcircuit probe must NOT overwrite top-level M1
                {
                  name: "@m.x2.m1[id]",
                  quantity: "current",
                  unit: "A",
                  value: 999e-3,
                },
              ],
            },
          ],
        },
      },
    } as unknown as Run;

    const prepared = {
      vectors: [
        { probeId: "p-id", vector: "@m1[id]", quantity: "current" },
        { probeId: "p-vgs", vector: "@m1[vgs]", quantity: "voltage" },
        { probeId: "p-vds", vector: "@m1[vds]", quantity: "voltage" },
        { probeId: "p-vth", vector: "@m1[vth]", quantity: "voltage" },
        { probeId: "p-vdsat", vector: "@m1[vdsat]", quantity: "voltage" },
        { probeId: "p-gm", vector: "@m1[gm]", quantity: "native" },
      ],
      signalTargets: {
        "v(out)": [
          {
            rootDocumentId: doc.id,
            documentId: doc.id,
            netId: "net-out",
            occurrence: [],
          },
        ],
        "v(in)": [
          {
            rootDocumentId: doc.id,
            documentId: doc.id,
            netId: "net-in",
            occurrence: [],
          },
        ],
      },
      deviceOperatingPoints: [
        {
          id: "op-m1",
          documentId: doc.id,
          instanceId: "inst-m1",
          occurrence: [],
          reference: "M1",
          polarity: "nmos",
          values: [
            {
              parameter: "id",
              label: "Id",
              unit: "A",
              expression: {
                kind: "acquisition",
                acquisitionId: "p-id",
                quantity: "current",
              },
            },
            {
              parameter: "vgs",
              label: "Vgs",
              unit: "V",
              expression: {
                kind: "acquisition",
                acquisitionId: "p-vgs",
                quantity: "voltage",
              },
            },
            {
              parameter: "vds",
              label: "Vds",
              unit: "V",
              expression: {
                kind: "acquisition",
                acquisitionId: "p-vds",
                quantity: "voltage",
              },
            },
            {
              parameter: "vth",
              label: "Vth",
              unit: "V",
              expression: {
                kind: "acquisition",
                acquisitionId: "p-vth",
                quantity: "voltage",
              },
            },
            {
              parameter: "vdsat",
              label: "Vdsat",
              unit: "V",
              expression: {
                kind: "acquisition",
                acquisitionId: "p-vdsat",
                quantity: "voltage",
              },
            },
            {
              parameter: "gm",
              label: "gm",
              unit: "S",
              expression: {
                kind: "acquisition",
                acquisitionId: "p-gm",
                quantity: "native",
              },
            },
          ],
        },
      ],
    } as unknown as Prepared;

    const overlay = extractOperatingPointOverlay({
      run,
      prepared,
      activeDocument: doc,
      resolver,
    });

    expect(overlay).not.toBeNull();
    expect(overlay!.nets).toHaveLength(2);
    expect(overlay!.nets.find((n) => n.netId === "net-out")!.voltageText).toBe(
      "912 mV",
    );

    expect(overlay!.devices).toHaveLength(1);
    const m1 = overlay!.devices[0]!;
    expect(m1.instanceId).toBe("inst-m1");
    expect(m1.region).toBe("saturation");
    expect(m1.summaryText).toBe("120 µA · gm 1.4 mS · sat");
    expect(m1.secondaryText).toContain("Vgs 750 mV");
    expect(m1.secondaryText).toContain("Vds 912 mV");
    expect(m1.secondaryText).toContain("Vdsat 250 mV");

    // Viewing a different hierarchical occurrence does NOT leak top-level fallback nets or devices
    const childOverlay = extractOperatingPointOverlay({
      run,
      prepared,
      activeDocument: doc,
      resolver,
      hierarchyPath: [
        {
          parentDocumentId: "parent-doc",
          instanceId: "inst-x1",
          childDocumentId: doc.id,
        },
      ],
    });
    expect(childOverlay!.nets).toHaveLength(0);
    expect(childOverlay!.devices).toHaveLength(0);

    // Strictly read-only: schematic document is untouched
    expect(JSON.stringify(doc)).toBe(snapshotBefore);
  });
});
