import { createEmptyDocument, freezeSnapshot } from "@icm/model";
import { describe, expect, it } from "vitest";

import {
  resolveCommittedDocumentLogicalNets,
  resolveDocumentLogicalNets,
  validateLogicalNetContract,
} from "./logical-net.js";

describe("resolved logical Nets", () => {
  it("reuses only explicitly committed Document revisions", () => {
    const document = createEmptyDocument("document-cache", "Document cache");
    document.nets.push({ id: "net-a", terminals: [] });

    const committed = freezeSnapshot(structuredClone(document));
    const first = resolveCommittedDocumentLogicalNets(committed);
    const repeated = resolveCommittedDocumentLogicalNets(committed);
    expect(repeated).toBe(first);

    document.nets.push({ id: "net-b", terminals: [] });
    document.revision += 1;
    const revised = resolveCommittedDocumentLogicalNets(
      freezeSnapshot(structuredClone(document)),
    );
    expect(revised).not.toBe(first);
    expect(revised.groups.map((group) => group.id)).toEqual(["net-a", "net-b"]);
  });

  it("keeps mutable read callers live when membership changes without a revision", () => {
    const document = createEmptyDocument("mutable-read", "Mutable read");
    document.nets.push({ id: "net-a", terminals: [] });
    expect(resolveCommittedDocumentLogicalNets(document).groups).toHaveLength(
      1,
    );

    document.nets.push({ id: "net-b", terminals: [] });
    expect(
      resolveCommittedDocumentLogicalNets(document).groups.map(
        (group) => group.id,
      ),
    ).toEqual(["net-a", "net-b"]);
  });

  it("keeps the raw resolver live for mutable transaction drafts", () => {
    const document = createEmptyDocument("document-draft", "Document draft");
    document.nets.push({ id: "net-a", terminals: [] });
    expect(resolveDocumentLogicalNets(document).groups).toHaveLength(1);

    document.nets.push({ id: "net-b", terminals: [] });
    expect(resolveDocumentLogicalNets(document).groups).toHaveLength(2);
  });

  it("keeps source name hints non-electrical while resolving visible scoped names deterministically", () => {
    const document = createEmptyDocument("document", "Document");
    document.nets.push(
      { id: "net-d", terminals: [] },
      { id: "net-a", terminals: [] },
      { id: "net-c", terminals: [] },
      { id: "net-b", terminals: [] },
    );
    document.connectivityEvidence.push(
      {
        id: "claim-a",
        kind: "name-claim",
        netId: "net-a",
        name: "Bias",
        owner: { kind: "net-label", annotationId: "label-a" },
        scope: "local",
      },
      {
        id: "claim-b",
        kind: "name-claim",
        netId: "net-b",
        name: "BIAS",
        owner: { kind: "net-label", annotationId: "label-b" },
        scope: "local",
      },
      {
        id: "source-b",
        kind: "spice-source",
        netId: "net-b",
        sourceNetId: "source-shared",
      },
      {
        id: "source-c",
        kind: "spice-source",
        netId: "net-c",
        sourceNetId: "source-shared",
      },
      {
        id: "hint-c",
        kind: "net-name-hint",
        netId: "net-c",
        sourceName: "OUT",
        origin: "spice-import",
      },
      {
        id: "hint-d",
        kind: "net-name-hint",
        netId: "net-d",
        sourceName: "out",
        origin: "spice-import",
      },
    );

    const resolved = resolveDocumentLogicalNets(document);
    expect(resolved.groups).toEqual([
      expect.objectContaining({
        id: "net-a",
        baseNetIds: ["net-a", "net-b"],
        name: "Bias",
        scope: "local",
        sourceNetIds: ["source-shared"],
        conflicts: [],
      }),
      expect.objectContaining({
        id: "net-c",
        baseNetIds: ["net-c"],
        sourceNetIds: ["source-shared"],
        conflicts: [],
      }),
      expect.objectContaining({
        id: "net-d",
        baseNetIds: ["net-d"],
        sourceNetIds: [],
        conflicts: [],
      }),
    ]);
    expect(resolved.byBaseNetId.get("net-d")?.id).toBe("net-d");
  });

  it("keeps conflicting claims on one physical Base Net inspectable", () => {
    const document = createEmptyDocument("document", "Document");
    document.nets.push({ id: "net-a", terminals: [] });
    document.connectivityEvidence.push(
      {
        id: "claim-a",
        kind: "name-claim",
        netId: "net-a",
        name: "A",
        owner: { kind: "net-label", annotationId: "label-a" },
        scope: "local",
      },
      {
        id: "claim-b",
        kind: "name-claim",
        netId: "net-a",
        name: "B",
        owner: { kind: "net-label", annotationId: "label-b" },
        scope: "global",
      },
    );
    expect(resolveDocumentLogicalNets(document).groups[0]).toMatchObject({
      baseNetIds: ["net-a"],
      conflicts: ["name-conflict", "scope-conflict"],
    });
    expect(resolveDocumentLogicalNets(document).groups[0]).not.toHaveProperty(
      "name",
    );
  });

  it("derives global scope for same-name local and global claims on one physical Net", () => {
    const document = createEmptyDocument("document", "Document");
    document.nets.push({ id: "net-vdd", terminals: [] });
    document.connectivityEvidence.push(
      {
        id: "claim-local",
        kind: "name-claim",
        netId: "net-vdd",
        name: "VDD",
        owner: { kind: "net-label", annotationId: "label-local" },
        scope: "local",
      },
      {
        id: "claim-global",
        kind: "name-claim",
        netId: "net-vdd",
        name: "vdd",
        owner: { kind: "power-marker", objectId: "VDD1" },
        scope: "global",
        powerDomain: "vdd",
      },
    );

    expect(resolveDocumentLogicalNets(document).groups[0]).toMatchObject({
      name: "vdd",
      scope: "global",
      conflicts: [],
      evidenceIds: ["claim-global", "claim-local"],
    });
  });

  it("does not promote a legacy source spelling into a Logical Net name", () => {
    const document = createEmptyDocument("document", "Document");
    document.nets.push(
      { id: "legacy", terminals: [] },
      { id: "marker", terminals: [] },
    );
    document.connectivityEvidence.push({
      id: "claim-vdd",
      kind: "net-name-hint",
      netId: "marker",
      sourceName: "vdd",
      origin: "legacy-explicit-net-property",
    });

    expect(resolveDocumentLogicalNets(document).groups).toEqual([
      expect.objectContaining({ baseNetIds: ["legacy"], powerDomain: "none" }),
      expect.objectContaining({
        baseNetIds: ["marker"],
        powerDomain: "none",
      }),
    ]);
    expect(resolveDocumentLogicalNets(document).groups[1]).not.toHaveProperty(
      "name",
    );
  });

  it("does not let a source name hint conflict with a visible marker claim", () => {
    const document = createEmptyDocument("document", "Document");
    document.nets.push({
      id: "net",

      terminals: [],
    });
    document.connectivityEvidence.push(
      {
        id: "hint-bias",
        kind: "net-name-hint",
        netId: "net",
        sourceName: "BIAS",
        origin: "spice-import",
      },
      {
        id: "claim-output",
        kind: "name-claim",
        netId: "net",
        name: "OUTPUT",
        owner: { kind: "power-marker", objectId: "marker" },
        scope: "local",
        powerDomain: "vdd",
      },
    );

    expect(resolveDocumentLogicalNets(document).groups[0]).toMatchObject({
      name: "OUTPUT",
      conflicts: [],
      powerDomain: "vdd",
    });
  });

  it("joins formal Cell Pins and visible labels through the same scoped name", () => {
    const document = createEmptyDocument("document", "Document");
    document.nets.push(
      { id: "net-port", terminals: [] },
      { id: "net-label", terminals: [] },
    );
    document.netlist = {
      name: "Document",
      formalParameters: [],
      terminals: [
        {
          id: "terminal-p1",
          name: "P1",
          netId: "net-port",
          direction: "input",
          interfaceInstanceIds: ["P1"],
        },
      ],
    };
    document.connectivityEvidence.push({
      id: "claim-p1",
      kind: "name-claim",
      netId: "net-label",
      name: "P1",
      owner: { kind: "net-label", annotationId: "label-p1" },
      scope: "local",
    });

    expect(resolveDocumentLogicalNets(document).groups).toEqual([
      expect.objectContaining({
        baseNetIds: ["net-label", "net-port"],
        name: "P1",
        conflicts: [],
      }),
    ]);
  });

  it("reports a different Net Label on a formal Port even when both names resolve to one node", () => {
    const document = createEmptyDocument("document", "Document");
    document.nets.push(
      { id: "net-port", terminals: [] },
      { id: "net-remote", terminals: [] },
    );
    document.netlist!.terminals.push({
      id: "terminal-vin",
      name: "Vin",
      netId: "net-port",
      direction: "input",
      interfaceInstanceIds: ["P1"],
    });
    document.connectivityEvidence.push(
      {
        id: "claim-on-port",
        kind: "name-claim",
        netId: "net-port",
        name: "Bias",
        owner: { kind: "net-label", annotationId: "label-on-port" },
        scope: "local",
      },
      {
        id: "claim-remote",
        kind: "name-claim",
        netId: "net-remote",
        name: "BIAS",
        owner: { kind: "net-label", annotationId: "label-remote" },
        scope: "local",
      },
    );

    expect(resolveDocumentLogicalNets(document).groups).toEqual([
      expect.objectContaining({
        baseNetIds: ["net-port", "net-remote"],
        conflicts: ["name-conflict"],
      }),
    ]);
    expect(validateLogicalNetContract(document)).toEqual([
      {
        code: "CONFLICTING_LOGICAL_NET_NAME",
        netIds: ["net-port", "net-remote"],
      },
    ]);
  });

  it("uses one visible formal Port spelling as the current Logical Net name", () => {
    const document = createEmptyDocument("document", "Document");
    document.nets.push({ id: "net-out", terminals: [] });
    document.netlist = {
      name: "Cell",
      terminals: [
        {
          id: "terminal-out-a",
          name: "Vout",
          netId: "net-out",
          direction: "output",
          interfaceInstanceIds: ["port-out-a"],
        },
        {
          id: "terminal-out-b",
          name: "VOUT",
          netId: "net-out",
          direction: "output",
          interfaceInstanceIds: ["port-out-b"],
        },
      ],
      formalParameters: [],
    };

    expect(resolveDocumentLogicalNets(document).groups[0]).toMatchObject({
      name: "Vout",
      baseNetIds: ["net-out"],
      formalTerminalIds: ["terminal-out-a", "terminal-out-b"],
      conflicts: [],
    });
  });

  it("derives a formal VDD Power Cell Pin as local VDD without a name claim", () => {
    const document = createEmptyDocument("document", "Document");
    document.instances.push({
      id: "VDD1",
      symbolId: "vdd-port",
      placement: null,
    });
    document.nets.push({
      id: "net-vdd",
      terminals: [{ instanceId: "VDD1", pinName: "P" }],
    });
    document.netlist!.terminals.push({
      id: "terminal-vdd1",
      name: "VDD",
      netId: "net-vdd",
      direction: "inout",
      interfaceInstanceIds: ["VDD1"],
    });

    expect(resolveDocumentLogicalNets(document).groups[0]).toMatchObject({
      name: "VDD",
      scope: "local",
      powerDomain: "vdd",
      formalTerminalIds: ["terminal-vdd1"],
      conflicts: [],
    });
  });

  it("lets a Cell Pin stand on the supply its marker names", () => {
    const document = createEmptyDocument("document", "Document");
    document.instances.push({
      id: "VDD1",
      symbolId: "vdd-port",
      placement: null,
    });
    document.nets.push({
      id: "net-vdd",
      terminals: [{ instanceId: "VDD1", pinName: "P" }],
    });
    document.netlist!.terminals.push({
      id: "terminal-vdd1",
      name: "VDD",
      netId: "net-vdd",
      direction: "inout",
      interfaceInstanceIds: ["VDD1"],
    });
    document.connectivityEvidence.push({
      id: "claim-global-vdd",
      kind: "name-claim",
      netId: "net-vdd",
      name: "VDD",
      scope: "global",
      powerDomain: "vdd",
      owner: { kind: "power-marker", objectId: "VDD1" },
    });

    // The marker is a global connector wherever it is drawn: exposing one as
    // a Pin must not take it out of the supply, or a Cell with a VDD Pin and
    // a VDD rail carries two different Nets both spelled VDD.
    expect(resolveDocumentLogicalNets(document).groups[0]).toMatchObject({
      name: "VDD",
      scope: "global",
      powerDomain: "vdd",
      conflicts: [],
    });
    expect(validateLogicalNetContract(document)).toEqual([]);
  });

  it("keeps a supply Pin on its declared global supply when a separate local label has the same name", () => {
    const document = createEmptyDocument("document", "Document");
    document.instances.push({
      id: "VSS1",
      symbolId: "named-ground",
      placement: null,
    });
    document.nets.push(
      { id: "pin", terminals: [{ instanceId: "VSS1", pinName: "P" }] },
      { id: "supply", terminals: [] },
      { id: "stub", terminals: [] },
    );
    document.netlist!.terminals.push({
      id: "terminal-vss",
      name: "VSS",
      direction: "inout",
      netId: "pin",
      interfaceInstanceIds: ["VSS1"],
    });
    document.connectivityEvidence.push(
      {
        id: "declaration",
        kind: "name-claim",
        netId: "supply",
        name: "vss",
        scope: "global",
        powerDomain: "vdd",
        owner: { kind: "authored-global" },
      },
      {
        id: "label",
        kind: "name-claim",
        netId: "stub",
        name: "VSS",
        scope: "local",
        owner: { kind: "net-label", annotationId: "stub-label" },
      },
    );
    const { byBaseNetId } = resolveDocumentLogicalNets(document);
    expect(byBaseNetId.get("pin")).toMatchObject({
      baseNetIds: ["pin", "supply"],
      scope: "global",
    });
    expect(byBaseNetId.get("stub")).toMatchObject({
      baseNetIds: ["stub"],
      scope: "local",
    });
  });

  it("joins a VDD Power Cell Pin and a plain VDD Port as one Pin", () => {
    const document = createEmptyDocument("document", "Document");
    document.instances.push(
      { id: "VDD1", symbolId: "vdd-port", placement: null },
      { id: "P1", symbolId: "port", placement: null },
    );
    document.nets.push(
      { id: "net-z-marker", terminals: [{ instanceId: "VDD1", pinName: "P" }] },
      { id: "net-port", terminals: [{ instanceId: "P1", pinName: "P" }] },
    );
    document.netlist!.terminals.push(
      {
        id: "terminal-vdd1",
        name: "VDD",
        netId: "net-z-marker",
        direction: "inout",
        interfaceInstanceIds: ["VDD1"],
      },
      {
        id: "terminal-p1",
        name: "vdd",
        netId: "net-port",
        direction: "passive",
        interfaceInstanceIds: ["P1"],
      },
    );

    const { groups } = resolveDocumentLogicalNets(document);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      name: "VDD",
      baseNetIds: ["net-port", "net-z-marker"],
      formalTerminalIds: ["terminal-p1", "terminal-vdd1"],
      powerDomain: "vdd",
      conflicts: [],
    });
    expect(validateLogicalNetContract(document)).toEqual([]);
  });

  it("still rejects an ordinary Cell Pin standing on a Global Net", () => {
    const document = createEmptyDocument("document", "Document");
    document.instances.push({ id: "P1", symbolId: "port", placement: null });
    document.nets.push({
      id: "net-bus",
      terminals: [{ instanceId: "P1", pinName: "P" }],
    });
    document.netlist!.terminals.push({
      id: "terminal-bus",
      name: "BUS",
      netId: "net-bus",
      direction: "inout",
      interfaceInstanceIds: ["P1"],
    });
    document.connectivityEvidence.push({
      id: "claim-global-bus",
      kind: "name-claim",
      netId: "net-bus",
      name: "BUS",
      scope: "global",
      owner: { kind: "net-label", annotationId: "label-bus" },
    });

    expect(resolveDocumentLogicalNets(document).groups[0]?.conflicts).toContain(
      "formal-global-conflict",
    );
    expect(validateLogicalNetContract(document)).toContainEqual({
      code: "FORMAL_PORT_GLOBAL_NET_CONFLICT",
      netIds: ["net-bus"],
    });
  });

  it("keeps SPICE ground 0 as the existing formal/global reference exception", () => {
    const document = createEmptyDocument("document", "Document");
    document.instances.push(
      { id: "P1", symbolId: "port", placement: null },
      { id: "GND1", symbolId: "ground", placement: null },
    );
    document.nets.push({
      id: "net-ground",
      terminals: [
        { instanceId: "P1", pinName: "P" },
        { instanceId: "GND1", pinName: "0" },
      ],
    });
    document.netlist!.terminals.push({
      id: "terminal-ground",
      name: "0",
      netId: "net-ground",
      direction: "inout",
      interfaceInstanceIds: ["P1"],
    });
    document.connectivityEvidence.push({
      id: "claim-ground",
      kind: "name-claim",
      netId: "net-ground",
      name: "0",
      scope: "global",
      powerDomain: "ground",
      owner: { kind: "power-marker", objectId: "GND1" },
    });

    expect(resolveDocumentLogicalNets(document).groups[0]).toMatchObject({
      name: "0",
      scope: "global",
      powerDomain: "ground",
      conflicts: [],
    });
    expect(validateLogicalNetContract(document)).toEqual([]);
  });
});
