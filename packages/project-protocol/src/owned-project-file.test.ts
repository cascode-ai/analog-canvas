import { readFileSync } from "node:fs";
import { executeTransaction } from "../../edit-engine/src/transaction.js";
import { builtInSymbols } from "@icm/symbols";
import { describe, expect, it } from "vitest";
import { createEmptyProject, InstanceNetlistDataSchema } from "@icm/model";
import {
  withProjectComponentDefinitions,
  createProjectSymbolResolver,
  externalSubcircuitSymbolId,
} from "@icm/symbols";
import { renderDocumentSvg } from "@icm/render-svg";
import { analyzeDesignNetlist } from "@icm/netlist";
import {
  parseProject,
  serializeProject,
  AUTHORED_GLOBAL_NET_FILE_VERSION,
  AUTHORED_PIN_ORDER_FILE_VERSION,
  CAN_WRITE_AUTHORED_GLOBAL_NETS,
  CAN_WRITE_AUTHORED_PIN_ORDER,
  needsAuthoredPinOrderWriter,
  tryParseProjectWithMetadata,
  CURRENT_PROJECT_FILE_VERSION,
  canonicalConnectionIndexes,
} from "./index.js";
import {
  decodeProjectFile,
  encodeProjectFile,
  rejectPinNameOrientation,
} from "./owned-project-file.js";
import { legacyProjectFile } from "./legacy-project.test-support.js";
import { planProjectCodeCommit } from "../../../apps/editor/src/features/project-code/project-code.js";

const fixture = () =>
  parseProject(
    readFileSync(
      "fixtures/projects/differential-stage/project.icproj.json",
      "utf8",
    ),
  );

describe("instance-owned portable source", () => {
  it("edits a legacy passive substrate and preserves the formal spelling for schema 91 readers", () => {
    const project = createEmptyProject("old-passive", "Library passive");
    const document = project.documents[0]!;
    project.externalSubcircuitDefinitions.push({
      id: "res",
      name: "custom_res",
      interfaceStatus: "declared",
      formalParameters: [],
      terminals: ["A", "B", "SUB"].map((name) => ({
        id: name,
        name,
        direction: "inout",
      })),
    });
    document.instances.push({
      id: "res1",
      symbolId: "resistor",
      reference: "X1",
      placement: null,
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "res" },
        parameters: {},
      },
    });
    const netIds = ["left", "right", "independent-substrate"];
    for (const [i, name] of ["A", "B", "SUB"].entries())
      document.nets.push({
        id: netIds[i]!,
        terminals: [{ instanceId: "res1", pinName: name }],
      });
    let current = parseProject(
      JSON.stringify(
        encodeProjectFile(withProjectComponentDefinitions(project), 91),
      ),
    );
    const pinsOn = (c: typeof current, netId: string) =>
      c.documents[0]!.nets.find(({ id }) => id === netId)
        ?.terminals.filter(({ instanceId }) => instanceId === "res1")
        .map(({ pinName }) => pinName) ?? [];
    expect(pinsOn(current, "independent-substrate")).toEqual(["VSS"]);
    for (const netId of ["left", null]) {
      const parent = current.documents[0]!;
      const edit = executeTransaction(
        parent,
        {
          transactionId: "move-" + (netId ?? "auto"),
          documentId: parent.id,
          expectedRevision: parent.revision,
          actor: { kind: "human", id: "designer" },
          edits: [
            {
              kind: "set_property_terminal_net",
              instanceId: "res1",
              pinName: "VSS",
              netId,
            },
          ],
        },
        {
          symbolResolver: createProjectSymbolResolver(current, builtInSymbols),
        },
      );
      expect(edit.ok).toBe(true);
      if (!edit.ok) return;
      current = { ...current, documents: [edit.document] };
      const compatible = encodeProjectFile(current, 91);
      const raw = decodeProjectFile(compatible);
      const legacyPins = raw.documents[0].nets
        .find((net: { id: string }) => net.id === "left")
        ?.terminals.map((pin: { pinName: string }) => pin.pinName);
      expect(new Set(legacyPins)).toEqual(
        new Set(netId ? ["A", "SUB"] : ["A"]),
      );
      current = parseProject(serializeProject(current));
      expect(pinsOn(current, "independent-substrate")).toEqual([]);
      expect(new Set(pinsOn(current, "left"))).toEqual(
        new Set(netId ? ["1", "VSS"] : ["1"]),
      );
    }
  });

  it("reads authored globals with schema 91 and gates earlier writers", () => {
    const project = createEmptyProject("authored-global", "Global supply");
    const cell = project.documents[0]!;
    cell.nets.push({ id: "v5", terminals: [] });
    cell.connectivityEvidence.push({
      id: "v5-declaration",
      kind: "name-claim",
      netId: "v5",
      owner: { kind: "authored-global" },
      scope: "global",
      powerDomain: "vdd",
      name: "V5",
    });
    const file = encodeProjectFile(project, AUTHORED_GLOBAL_NET_FILE_VERSION);
    const reopened = parseProject(JSON.stringify(file));
    expect(reopened.documents[0]!.connectivityEvidence).toEqual(
      cell.connectivityEvidence,
    );
    expect(() =>
      parseProject(JSON.stringify({ ...file, schemaVersion: 90 })),
    ).toThrow(/Authored global Nets require Project schema 91/);
    if (CAN_WRITE_AUTHORED_GLOBAL_NETS)
      expect(parseProject(serializeProject(reopened))).toEqual(reopened);
    else
      expect(() => serializeProject(reopened)).toThrow(/needs a newer writer/);
  });

  it("reads an authored Pin order with schema 92 and gates earlier writers (#2843)", () => {
    const project = createEmptyProject("pin-order", "Supplies last");
    const cell = project.documents[0]!;
    cell.netlist!.pinOrder = "authored";
    const file = encodeProjectFile(project, AUTHORED_PIN_ORDER_FILE_VERSION);
    const reopened = parseProject(JSON.stringify(file));
    expect(reopened.documents[0]!.netlist!.pinOrder).toBe("authored");
    expect(() =>
      parseProject(JSON.stringify({ ...file, schemaVersion: 91 })),
    ).toThrow(/An authored Pin order requires Project schema 92/);
    expect(needsAuthoredPinOrderWriter(reopened.documents[0]!)).toBe(
      !CAN_WRITE_AUTHORED_PIN_ORDER,
    );
    if (CAN_WRITE_AUTHORED_PIN_ORDER)
      expect(parseProject(serializeProject(reopened))).toEqual(reopened);
    else
      expect(() => serializeProject(reopened)).toThrow(/needs a newer writer/);
  });

  it("keeps a family follower distinct from an identical explicit model across a file round trip", () => {
    const project = createEmptyProject("model-scope", "Two NMOS");
    for (const id of ["M1", "M2"])
      project.documents[0]!.instances.push({
        id,
        reference: id,
        symbolId: "nmos",
        placement: null,
        netlist: {
          binding: { kind: "model", deviceClass: "mos", name: "nmos1v" },
          parameters: { w: "120n", l: "45n" },
          placementDefaults: ["l"],
        },
      });
    const file = encodeProjectFile(
      withProjectComponentDefinitions(project),
      93,
    );
    file.netlistSettings = {
      process: "gpdk045",
      profiles: {
        sg13g2: {
          devices: {
            npn: { target: "npn13G2", parameters: {}, substrate: "" },
          },
          targetParameters: { npn: { npn13G2: { m: "2" } } },
        },
      },
    };
    expect(() => parseProject(JSON.stringify(file))).toThrow();
    file.netlistSettings.profiles.sg13g2.targetParameters.npn = {
      npn13g2: { m: "2" },
    };
    file.documents[0].instances[0].followGlobal = true;
    const reopened = parseProject(JSON.stringify(file));
    expect(reopened.netlistSettings).toEqual(file.netlistSettings);
    const [first, second] = reopened.documents[0]!.instances;
    expect(first!.netlist).toEqual({ ...second!.netlist, followGlobal: true });
    expect(second!.netlist?.followGlobal).toBeUndefined();
    expect(() =>
      parseProject(JSON.stringify({ ...file, schemaVersion: 92 })),
    ).toThrow(/schema 93/);
    delete file.netlistSettings;
    expect(() =>
      parseProject(JSON.stringify({ ...file, schemaVersion: 92 })),
    ).toThrow(/schema 93/);
    delete file.documents[0].instances[0].followGlobal;
    file.documents[0].instances[0].placementDefaults = { value: "1p" };
    expect(() =>
      parseProject(JSON.stringify({ ...file, schemaVersion: 92 })),
    ).toThrow(/schema 93/);
    if (CURRENT_PROJECT_FILE_VERSION < 93)
      expect(() => serializeProject(reopened)).toThrow(/needs a newer writer/);
    else expect(parseProject(serializeProject(reopened))).toEqual(reopened);
  });

  it("reads MOS placement defaults without guessing the origin of older parameters", () => {
    const project = createEmptyProject("mos-defaults", "MOS defaults");
    const parameters = { w: "1u", l: "150n", nf: "1", m: "1" };
    project.documents[0]!.instances.push({
      id: "M1",
      reference: "M1",
      symbolId: "nmos",
      placement: null,
      netlist: { parameters },
    });
    const prior = {
      ...JSON.parse(serializeProject(project)),
      schemaVersion: 89,
    };
    expect(
      parseProject(JSON.stringify(prior)).documents[0]!.instances[0]!.netlist,
    ).toEqual({ parameters });

    const file = { ...structuredClone(prior), schemaVersion: 90 };
    file.documents[0].instances[0].parameters = { l: "150n", m: "1" };
    file.documents[0].instances[0].placementDefaults = { w: "1u", nf: "1" };
    const loaded = parseProject(JSON.stringify(file));
    expect(loaded.documents[0]!.instances[0]!.netlist).toEqual({
      parameters,
      placementDefaults: ["w", "nf"],
    });
    expect(() =>
      parseProject(JSON.stringify({ ...file, schemaVersion: 89 })),
    ).toThrow(/placement defaults require Project schema 90/);
    expect(() => parseProject(JSON.stringify(loaded))).toThrow(
      /placement defaults require Project schema 90/,
    );
    const serialized = serializeProject(loaded);
    expect(JSON.parse(serialized).documents[0].instances[0]).toMatchObject({
      parameters: { l: "150n", m: "1" },
      placementDefaults: { w: "1u", nf: "1" },
    });
    const reopened = parseProject(serialized);
    const netlist = reopened.documents[0]?.instances[0]?.netlist;
    expect(netlist?.parameters).toEqual(parameters);
    expect(new Set(netlist?.placementDefaults)).toEqual(new Set(["w", "nf"]));
    expect(serializeProject(reopened)).toBe(serialized);
    file.documents[0].instances[0].placementDefaults = { L: "150n" };
    expect(tryParseProjectWithMetadata(JSON.stringify(file))).toMatchObject({
      ok: false,
    });
    expect(
      InstanceNetlistDataSchema.safeParse({
        parameters: { W: "1u", w: "2u" },
        placementDefaults: ["w"],
      }).success,
    ).toBe(false);
  });

  it("round-trips an ambiguous array prefix and reads earlier group files", () => {
    const project = createEmptyProject("range-prefix", "Range prefix");
    const cell = project.documents[0]!;
    for (const ref of ["R27", "R26"])
      cell.instances.push({
        id: ref,
        reference: ref,
        symbolId: "resistor",
        placement: null,
        netlist: {
          binding: { kind: "primitive", deviceClass: "resistor" },
          parameters: { value: "1k" },
        },
      });
    cell.instanceGroups = [
      {
        id: "array",
        memberIds: ["R27", "R26"],
        collapsed: true,
        referencePrefix: "R2",
      },
    ];
    const file = JSON.parse(serializeProject(project));
    expect(file.schemaVersion).toBe(CURRENT_PROJECT_FILE_VERSION);
    expect(
      parseProject(JSON.stringify(file)).documents[0]!.instanceGroups,
    ).toEqual(cell.instanceGroups);
    for (const schemaVersion of [84, 85]) {
      const prior = { ...structuredClone(file), schemaVersion };
      expect(() => parseProject(JSON.stringify(prior))).toThrow(/schema 86/);
      delete prior.documents[0].instanceGroups[0].referencePrefix;
      expect(
        parseProject(JSON.stringify(prior)).documents[0]!.instanceGroups?.[0]
          ?.memberIds,
      ).toEqual(["R27", "R26"]);
    }
  });

  it("round-trips a drafting arc and rejects it in an older envelope", () => {
    const project = createEmptyProject("arc", "Arc");
    project.documents[0]!.drafting = {
      objects: [
        {
          id: "arc-1",
          kind: "arc",
          locked: false,
          zIndex: 0,
          anchor: { kind: "free", position: { x: 0, y: 0 } },
          start: { x: 0, y: 0 },
          through: { x: 20, y: -20 },
          end: { x: 40, y: 0 },
          lineStyle: "solid",
        },
      ],
    };
    const saved = serializeProject(project);
    expect(JSON.parse(saved).schemaVersion).toBe(CURRENT_PROJECT_FILE_VERSION);
    expect(serializeProject(parseProject(saved))).toBe(saved);
    expect(
      parseProject(saved).documents[0]!.drafting!.objects[0],
    ).toMatchObject({ kind: "arc", through: { x: 20, y: -20 } });
    const older = JSON.parse(saved);
    older.schemaVersion = 85;
    expect(tryParseProjectWithMetadata(JSON.stringify(older))).toMatchObject({
      ok: false,
      diagnostics: [
        expect.objectContaining({
          code: "INVALID_PROJECT",
          message: expect.stringContaining("schema 87"),
        }),
      ],
    });
  });

  it("reads an external bus terminal's member Nets at schema 88 and rejects them in an older envelope", () => {
    const bits = [7, 6, 5, 4, 3, 2, 1, 0];
    const project = createEmptyProject("bus-external", "Bus external");
    project.externalSubcircuitDefinitions.push({
      id: "dac",
      name: "dac8",
      terminals: [
        {
          id: "dac-d",
          name: "D<7:0>",
          direction: "input",
          signal: {
            members: bits.map((bit) => ({ id: `d-${bit}`, name: `D<${bit}>` })),
          },
        },
      ],
      formalParameters: [],
      interfaceStatus: "declared",
    });
    const document = project.documents[0]!;
    document.instances.push({
      id: "X1",
      reference: "X1",
      symbolId: externalSubcircuitSymbolId("dac"),
      placement: { position: { x: 0, y: 0 }, rotation: 0, mirror: "none" },
      netlist: {
        binding: { kind: "external-subcircuit", definitionId: "dac" },
        parameters: {},
      },
    });
    for (const bit of bits) {
      document.instances.push({
        id: `R${bit}`,
        reference: `R${bit}`,
        symbolId: "resistor",
        placement: null,
        netlist: {
          binding: { kind: "primitive", deviceClass: "resistor" },
          parameters: { value: "1k" },
        },
      });
      document.nets.push({
        id: `d${bit}`,
        terminals: [
          { instanceId: "X1", pinName: "D<7:0>", memberId: `d-${bit}` },
          { instanceId: `R${bit}`, pinName: "1" },
        ],
      });
    }
    const file = encodeProjectFile(
      withProjectComponentDefinitions(project),
      88,
    );
    const reopened = parseProject(JSON.stringify(file)).documents[0]!;
    const memberNets = bits.map((bit) =>
      reopened.nets.find((net) =>
        net.terminals.some((terminal) => terminal.memberId === `d-${bit}`),
      )!,
    );
    expect(new Set(memberNets.map((net) => net.id)).size).toBe(8);
    for (const [index, net] of memberNets.entries())
      expect(net.terminals).toContainEqual({
        instanceId: `R${bits[index]}`,
        pinName: "1",
      });
    const older = { ...file, schemaVersion: 87 };
    expect(tryParseProjectWithMetadata(JSON.stringify(older))).toMatchObject({
      ok: false,
      diagnostics: [
        expect.objectContaining({
          code: "INVALID_PROJECT",
          message: expect.stringContaining("schema 88"),
        }),
      ],
    });
    // Both regions read schema 88, so the writer stamps it.
    const saved = serializeProject(project);
    expect(JSON.parse(saved).schemaVersion).toBe(CURRENT_PROJECT_FILE_VERSION);
    expect(serializeProject(parseProject(saved))).toBe(saved);
  });

  it("round-trips an explicit model selection and rejects it in an older envelope", () => {
    const project = createEmptyProject("model-selection", "Model selection");
    const document = project.documents[0]!;
    for (const reference of ["M1", "M2"]) {
      document.instances.push({
        id: reference,
        reference,
        symbolId: "nmos",
        placement: null,
        netlist: {
          binding: { kind: "model", deviceClass: "mos", name: "NMOS" },
          parameters: { w: "1u", l: "30n" },
        },
        importProvenance: {
          kind: "model",
          sourceMasterName: "NMOS",
          sourceTarget: "model:NMOS",
          status: "missing",
          modelType: "nmos",
        },
      });
    }
    const oldFile = JSON.parse(serializeProject(project));
    oldFile.schemaVersion = 84;
    const oldInstances = parseProject(JSON.stringify(oldFile)).documents[0]!
      .instances;
    expect(oldInstances.map(({ netlist }) => netlist?.binding)).toEqual([
      { kind: "model", deviceClass: "mos", name: "NMOS" },
      { kind: "model", deviceClass: "mos", name: "NMOS" },
    ]);

    for (const instance of document.instances) {
      const binding = instance.netlist?.binding;
      if (binding?.kind === "model") binding.origin = "canvas";
    }
    const saved = serializeProject(project);
    expect(JSON.parse(saved).schemaVersion).toBe(CURRENT_PROJECT_FILE_VERSION);
    expect(serializeProject(parseProject(saved))).toBe(saved);
    const downgraded = JSON.parse(saved);
    // The writer shares the target between both Instances in the portable defaults.
    expect(downgraded.defaults.instancesByType.nmos.target.origin).toBe(
      "canvas",
    );
    downgraded.schemaVersion = 84;
    expect(
      tryParseProjectWithMetadata(JSON.stringify(downgraded)),
    ).toMatchObject({
      ok: false,
      diagnostics: [
        expect.objectContaining({
          code: "INVALID_PROJECT",
          message: expect.stringContaining("schema 85"),
        }),
      ],
    });
  });

  it("reopens schema 81 with a previously allowed collinear body polygon", () => {
    const before = createEmptyProject("flat-polygon", "Flat polygon");
    const polygon = {
      kind: "polygon" as const,
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 20, y: 0 },
      ],
      fill: "none" as const,
      fillableBody: true as const,
    };
    before.componentDefinitions = [
      {
        symbol: {
          schemaVersion: 1,
          id: "legacy-flat",
          name: "Legacy flat",
          viewBox: { x: -10, y: -10, width: 40, height: 20 },
          pins: [
            {
              name: "P",
              role: "passive",
              at: { x: -10, y: 0 },
              direction: "west",
              presentation: { visibility: "visible" },
            },
          ],
          primitives: [polygon],
          variants: [],
        },
      },
    ];
    before.documents[0]!.instances.push({
      id: "flat",
      symbolId: "legacy-flat",
      placement: { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
    });
    const source = legacyProjectFile(serializeProject(before), 81);
    const parsed = parseProject(JSON.stringify(source));
    expect(parsed.componentDefinitions?.[0]?.symbol.primitives).toEqual([
      polygon,
    ]);
  });

  it("opens a legacy Project whose ordinary parameter is named bodyBounds", () => {
    const before = fixture();
    const instance = before.documents[0]!.instances.find(
      (item) => item.reference,
    )!;
    instance.netlist = {
      ...instance.netlist,
      parameters: { ...instance.netlist?.parameters, bodyBounds: "1k" },
    };
    const source = legacyProjectFile(
      serializeProject(withProjectComponentDefinitions(before)),
      73,
    );
    const result = tryParseProjectWithMetadata(JSON.stringify(source));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      result.project.documents[0]!.instances.find(
        (item) => item.id === instance.id,
      )!.netlist?.parameters,
    ).toEqual(instance.netlist.parameters);
  });

  it("keeps explicit Cell extents through Project Code and recovery bytes", () => {
    const before = createEmptyProject("bounds", "Bounds");
    const source = JSON.parse(serializeProject(before));
    source.documents[0].presentation.cellSymbol = {
      bodyBounds: { left: -20, right: 100, top: -40, bottom: 80 },
    };
    const commit = planProjectCodeCommit(
      before,
      JSON.stringify(source),
      before.topDocumentId,
    );
    expect(commit.ok).toBe(true);
    if (!commit.ok) return;
    const recovery = serializeProject(commit.project);
    expect(
      parseProject(recovery).documents[0]!.presentation.cellSymbol,
    ).toEqual({ bodyBounds: { left: -20, right: 100, top: -40, bottom: 80 } });
    expect(serializeProject(parseProject(recovery))).toBe(recovery);
  });
  it("round-trips all authored fields, rendering, and electrical analysis exactly", () => {
    const before = withProjectComponentDefinitions(fixture());
    const encoded = serializeProject(before);
    const loaded = parseProject(encoded);
    expect(canonicalConnectionIndexes(loaded)).toEqual(
      canonicalConnectionIndexes(before),
    );
    expect(JSON.parse(encoded).schemaVersion).toBe(
      CURRENT_PROJECT_FILE_VERSION,
    );
    expect(tryParseProjectWithMetadata(encoded)).toMatchObject({
      ok: true,
      migrated: false,
    });
    expect(serializeProject(loaded)).toBe(encoded);
    const resolver = createProjectSymbolResolver(loaded, []);
    for (const document of before.documents) {
      expect(
        renderDocumentSvg(
          loaded.documents.find((d) => d.id === document.id)!,
          resolver,
        ),
      ).toBe(renderDocumentSvg(document, resolver));
    }
    expect(analyzeDesignNetlist(loaded)).toEqual(analyzeDesignNetlist(before));
  });

  it("owns parameter/name labels in the same editable instance and keeps independent geometry", () => {
    const before = fixture();
    const instance = before.documents[0]!.instances.find((i) => i.reference)!;
    before.documents[0]!.annotations.push({
      id: "owned-name",
      kind: "instance-label",
      binding: { kind: "instance-reference", instanceId: instance.id },
      anchor: {
        kind: "object",
        objectId: instance.id,
        localOffset: { x: 0, y: -20 },
        fallbackPosition: { x: 10, y: 20 },
      },
      alignment: "middle",
      rotation: 0,
      locked: false,
    });
    const source = JSON.parse(serializeProject(before));
    const device = source.documents[0].instances.find(
      (i: any) => i.id === instance.id,
    );
    expect(device.type).toBe(instance.symbolId);
    expect(device.name).toBe(instance.reference);
    expect(device.labels.length).toBeGreaterThan(0);
    expect(
      source.documents[0].annotations.some(
        (label: any) => label.bind?.instanceId === instance.id,
      ),
    ).toBe(false);
    device.name = "M_RENAMED";
    device.coordinate[0] += 100;
    const commit = planProjectCodeCommit(
      before,
      JSON.stringify(source),
      before.topDocumentId,
    );
    expect(commit.ok).toBe(true);
    if (!commit.ok) return;
    const after = commit.project.documents[0]!.instances.find(
      (i) => i.id === instance.id,
    )!;
    expect(after.reference).toBe("M_RENAMED");
    expect(after.placement!.position.x).toBe(
      instance.placement!.position.x + 100,
    );
    expect(commit.project.documents[0]!.annotations).toEqual(
      before.documents[0]!.annotations,
    );
    expect(commit.project.documents[0]!.nets).toEqual(
      canonicalConnectionIndexes(before).documents[0]!.nets,
    );
  });

  it("round-trips a label-only named parameter display from schema 61", () => {
    const before = createEmptyProject("parameter-display", "Parameter display");
    const document = before.documents[0]!;
    const instance = {
      id: "T1",
      symbolId: "tcoil",
      reference: "T1",
      netlist: { parameters: { l1: "2n", l2: "3n", k: "0.9", cb: "1p" } },
      placement: {
        position: { x: 100, y: 100 },
        rotation: 0 as const,
        mirror: "none" as const,
      },
    };
    document.instances.push(instance);
    const parameter = "l1";
    document.annotations.push({
      id: "owned-parameter-label-only",
      kind: "instance-value",
      binding: {
        kind: "instance-value",
        instanceId: instance.id,
        parameter,
        showValue: false,
      },
      anchor: {
        kind: "object",
        objectId: instance.id,
        localOffset: { x: 0, y: 20 },
        fallbackPosition: { x: 10, y: 40 },
      },
      alignment: "start",
      rotation: 0,
      locked: false,
    });
    const portable = withProjectComponentDefinitions(before);

    const source = JSON.parse(serializeProject(portable));
    expect(source.schemaVersion).toBe(CURRENT_PROJECT_FILE_VERSION);
    const encodedInstance = source.documents[0].instances.find(
      (item: any) => item.id === instance.id,
    );
    expect(
      encodedInstance.labels.find(
        (label: any) => label.id === "owned-parameter-label-only",
      ).bind,
    ).toEqual({ parameter, showValue: false });
    expect(
      parseProject(JSON.stringify(source)).documents[0]!.annotations.find(
        (annotation) => annotation.id === "owned-parameter-label-only",
      )?.binding,
    ).toEqual({
      kind: "instance-value",
      instanceId: instance.id,
      parameter,
      showValue: false,
    });

    source.schemaVersion = 60;
    expect(() => parseProject(JSON.stringify(source))).toThrow(
      /Unknown field: showValue/,
    );
  });

  it("round-trips the Document style a copied object keeps in schema 64", () => {
    const before = fixture();
    const document = before.documents[0]!;
    const kept = { fontScale: 2, wireStrokeScale: 1.5 };
    const instance = document.instances[0]!;
    instance.documentStyle = kept;
    document.routes[0]!.documentStyle = { junctionRadiusScale: 1.3 };
    for (const annotation of document.annotations)
      annotation.documentStyle = {};
    document.drafting = {
      objects: [
        {
          id: "kept-note",
          kind: "text",
          locked: false,
          zIndex: 0,
          anchor: { kind: "free", position: { x: 100, y: 100 } },
          alignment: "start",
          rotation: 0,
          content: { runs: [{ kind: "text", value: "Note" }] },
          documentStyle: { annotationStrokeScale: 0.5 },
        },
      ],
    };
    const source = JSON.parse(
      serializeProject(withProjectComponentDefinitions(before)),
    );
    expect(source.schemaVersion).toBe(CURRENT_PROJECT_FILE_VERSION);
    const loaded = parseProject(JSON.stringify(source)).documents[0]!;
    expect(
      loaded.instances.find((item) => item.id === instance.id)?.documentStyle,
    ).toEqual(kept);
    expect(loaded.routes[0]!.documentStyle).toEqual({
      junctionRadiusScale: 1.3,
    });
    expect(loaded.annotations.map((item) => item.documentStyle)).toEqual(
      document.annotations.map(() => ({})),
    );
    expect(loaded.drafting?.objects[0]?.documentStyle).toEqual({
      annotationStrokeScale: 0.5,
    });

    source.schemaVersion = 63;
    expect(() => parseProject(JSON.stringify(source))).toThrow(
      /requires Project schema 64/,
    );
  });

  it("round-trips a Symbol body text's authored look in schema 62", () => {
    const before = createEmptyProject("body-text", "Body text");
    const formulaFormat = {
      runs: [
        {
          kind: "span" as const,
          style: "bold" as const,
          children: [
            { kind: "text" as const, value: "ADC" },
            {
              kind: "span" as const,
              style: "subscript" as const,
              children: [{ kind: "text" as const, value: "1" }],
            },
          ],
        },
      ],
    };
    before.documents[0]!.instances.push({
      id: "X1",
      symbolId: "adc",
      reference: "X1",
      signalFlowParameters: { formula: "ADC1", formulaFormat },
      placement: {
        position: { x: 100, y: 100 },
        rotation: 0,
        mirror: "none",
      },
    });
    const source = JSON.parse(
      serializeProject(withProjectComponentDefinitions(before)),
    );
    expect(source.schemaVersion).toBe(CURRENT_PROJECT_FILE_VERSION);
    expect(
      parseProject(JSON.stringify(source)).documents[0]!.instances[0]!
        .signalFlowParameters,
    ).toEqual({ formula: "ADC1", formulaFormat });

    source.schemaVersion = 61;
    expect(() => parseProject(JSON.stringify(source))).toThrow(
      /requires Project schema 62/,
    );
  });

  it("retains orphan placement, cross-owner anchors, rich text, hidden labels, and arbitrary IDs", () => {
    const project = createEmptyProject("owned", "Owned");
    const d = project.documents[0]!;
    d.instances.push(
      { id: "A:1/2", symbolId: "resistor", reference: "R1", placement: null },
      { id: "B", symbolId: "resistor", placement: null },
    );
    d.annotations.push({
      id: "cross",
      kind: "instance-label",
      binding: { kind: "instance-reference", instanceId: "A:1/2" },
      anchor: {
        kind: "object",
        objectId: "B",
        localOffset: { x: 10, y: 20 },
        fallbackPosition: { x: 100, y: 120 },
      },
      alignment: "end",
      rotation: 90,
      locked: true,
      visible: false,
      textColor: "#123456",
    });
    const prepared = withProjectComponentDefinitions(project);
    expect(parseProject(serializeProject(project))).toEqual(prepared);
    const source = JSON.parse(serializeProject(project));
    expect(source.documents[0].instances[0].labels[0].anchor.objectId).toBe(
      "B",
    );
    expect(source.documents[0].instances[0].coordinate).toBeNull();
  });

  it("keeps instance defaults in the file and makes them editable", () => {
    const source = JSON.parse(serializeProject(fixture()));
    source.defaults.instance.rotation = 90;
    const expected = source.documents[0].instances
      .filter((i: any) => i.coordinate && i.rotation === undefined)
      .map((i: any) => i.id);
    const result = parseProject(JSON.stringify(source));
    for (const instance of result.documents[0]!.instances.filter((i) =>
      expected.includes(i.id),
    ))
      expect(instance.placement!.rotation).toBe(90);
  });

  it.each(["placement", "symbolId", "netlist"])(
    "rejects a second conflicting %s representation",
    (key) => {
      const source = JSON.parse(serializeProject(fixture()));
      source.documents[0].instances[0][key] = {};
      expect(tryParseProjectWithMetadata(JSON.stringify(source))).toMatchObject(
        {
          ok: false,
          diagnostics: [{ path: ["documents", 0, "instances", 0, key] }],
        },
      );
    },
  );
  it("rejects missing/invalid defaults without discarding edits", () => {
    const source = JSON.parse(serializeProject(fixture()));
    source.defaults.instance.rotation = null;
    expect(tryParseProjectWithMetadata(JSON.stringify(source))).toMatchObject({
      ok: false,
    });
    delete source.defaults;
    expect(tryParseProjectWithMetadata(JSON.stringify(source))).toMatchObject({
      ok: false,
    });
  });

  it("stores network identity anchors without a second editable membership index", () => {
    const source = JSON.parse(serializeProject(fixture()));
    const document = source.documents[0];
    expect(
      document.nets.every((n: any) => !Object.hasOwn(n, "terminals")),
    ).toBe(true);
    expect(document.routes.every((r: any) => !Object.hasOwn(r, "netId"))).toBe(
      true,
    );
    expect(
      document.junctions.every((j: any) => !Object.hasOwn(j, "netId")),
    ).toBe(true);
    document.nets[0].terminals = [["incomplete"]];
    expect(tryParseProjectWithMetadata(JSON.stringify(source))).toMatchObject({
      ok: false,
    });
  });

  it("refuses unknown edits and missing definitions instead of silently dropping them", () => {
    const source = JSON.parse(serializeProject(fixture()));
    source.documents[0].instances[0].unknownSetting = 7;
    expect(tryParseProjectWithMetadata(JSON.stringify(source))).toMatchObject({
      ok: false,
    });
    delete source.documents[0].instances[0].unknownSetting;
    delete source.componentDefinitions;
    expect(tryParseProjectWithMetadata(JSON.stringify(source))).toMatchObject({
      ok: false,
      diagnostics: [{ path: ["componentDefinitions"] }],
    });
  });
});

describe("pin name orientation in older envelopes (#2731)", () => {
  const pin = { name: "AVDD", presentation: { nameOrientation: "along-pin" } };
  const symbol = { pins: [pin] };
  it.each([
    [
      "a Library part",
      { componentDefinitions: [{ symbol }] },
      ["componentDefinitions", 0, "symbol", "pins", 0],
    ],
    [
      "Cell artwork",
      {
        documents: [{ presentation: { cellSymbol: { artwork: { symbol } } } }],
      },
      [
        "documents",
        0,
        "presentation",
        "cellSymbol",
        "artwork",
        "symbol",
        "pins",
        0,
      ],
    ],
    [
      "a variant's auxiliary pin",
      {
        componentDefinitions: [
          { symbol: { pins: [], variants: [{ auxiliaryPins: [pin] }] } },
        ],
      },
      ["componentDefinitions", 0, "symbol", "variants", 0, "auxiliaryPins", 0],
    ],
  ])("is refused in %s with its path", (_, raw, path) => {
    expect(() => rejectPinNameOrientation(raw)).toThrow(
      expect.objectContaining({
        diagnostics: [
          expect.objectContaining({
            path: [...path, "presentation", "nameOrientation"],
            message: "A pin name orientation requires Project schema 89",
          }),
        ],
      }),
    );
  });

  it("leaves pins without it alone", () => {
    expect(() =>
      rejectPinNameOrientation({
        componentDefinitions: [
          { symbol: { pins: [{ name: "IN", presentation: {} }] } },
        ],
      }),
    ).not.toThrow();
  });
});
