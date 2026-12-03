import {
  createEmptyDocument,
  createEmptyProject,
  supplyLabelFormat,
} from "@icm/model";
import { InMemorySymbolResolver, builtInSymbols } from "@icm/symbols";
import { describe, expect, it } from "vitest";

import { resolveDocumentLogicalNets } from "@icm/derived";
import { gateRoutingOperationPlan } from "./routing-operation-plan.js";
import {
  planElectricalMarkerRename,
  planLogicalNetRename,
} from "./net-name-operation-planner.js";
import { executeProjectTransaction } from "./project-transaction.js";

const resolver = new InMemorySymbolResolver(builtInSymbols);

function addSupply(
  document: ReturnType<typeof createEmptyDocument>,
  id: string,
  netId: string,
  name = "VDD",
): void {
  document.instances.push({ id, symbolId: "vdd-port", placement: null });
  document.nets.push({
    id: netId,
    terminals: [{ instanceId: id, pinName: "P" }],
  });
  document.connectivityEvidence.push({
    id: `claim-${id}`,
    kind: "name-claim",
    netId,
    name,
    scope: "global",
    powerDomain: "vdd",
    owner: { kind: "power-marker", objectId: id },
  });
}

/** The label a placed global VDD Port shows, in its stored default look. */
function addSupplyLabel(
  document: ReturnType<typeof createEmptyDocument>,
  id: string,
  netId: string,
  name = "VDD",
): void {
  document.annotations.push({
    id: `power-label-${id.toLowerCase()}`,
    kind: "power-label",
    binding: { kind: "net-name", netId },
    formatOverride: supplyLabelFormat(name)!,
    netId,
    anchor: {
      kind: "object",
      objectId: id,
      localOffset: { x: 20, y: 0 },
      fallbackPosition: { x: 20, y: 0 },
    },
    alignment: "start",
    rotation: 0,
    locked: false,
  });
}

function nameLocalNet(
  document: ReturnType<typeof createEmptyDocument>,
  netId: string,
  name: string,
  scope: "local" | "global" = "local",
) {
  const annotationId = `label-${netId}`;
  document.annotations.push({
    id: annotationId,
    kind: "net-label",
    netId,
    binding: { kind: "net-name", netId },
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
    scope,
    owner: { kind: "net-label", annotationId },
  });
}

describe("Net name operation planner", () => {
  it("rejects a rename that would consume a local name through a mixed-scope Net", () => {
    const project = createEmptyProject("mixed-name", "Mixed claims");
    const document = project.documents[0]!;
    addSupply(document, "V1", "rail", "AVDD");
    document.nets.push({ id: "bias", terminals: [] });
    nameLocalNet(document, "rail", "AVDD");
    nameLocalNet(document, "bias", "VBODY");

    expect(planLogicalNetRename(project, document.id, "rail", "VBODY")).toMatch(
      /already|merge/i,
    );
  });

  it("rejects different authored names that would print as the same node", () => {
    const project = createEmptyProject(
      "printed-conflict",
      "Printed node conflict",
    );
    const document = project.documents[0]!;
    document.nets.push(
      { id: "bias", terminals: [] },
      { id: "phase", terminals: [] },
    );
    nameLocalNet(document, "bias", "BIAS");
    nameLocalNet(document, "phase", "φ1");
    expect(planLogicalNetRename(project, document.id, "bias", "phi1")).toMatch(
      /φ1 already uses the printed SPICE node phi1/,
    );
  });

  it("rejects a rename that would move implicit Bulk off an existing supply", () => {
    const project = createEmptyProject("implicit-bulk", "Implicit Bulk");
    const document = project.documents[0]!;
    document.instances.push({ id: "M1", symbolId: "pmos", placement: null });
    document.nets.push({ id: "rail", terminals: [] });
    nameLocalNet(document, "rail", "VDD");

    expect(planLogicalNetRename(project, document.id, "rail", "VBODY")).toMatch(
      /body|bulk|supply/i,
    );
  });
  it("checks supply polarity in every Cell that owns the global name", () => {
    const project = createEmptyProject(
      "global-polarity",
      "Global supply rename",
    );
    const top = project.documents[0]!;
    const child = createEmptyDocument("child", "Child");
    project.documents.push(child);
    top.nets.push({ id: "top-bias", terminals: [] });
    nameLocalNet(top, "top-bias", "VBIAS", "global");
    addSupply(child, "V1", "child-bias", "VBIAS");
    child.instances.push({ id: "M1", symbolId: "pmos", placement: null });
    expect(planLogicalNetRename(project, top.id, "top-bias", "VEE")).toMatch(
      /polarity/i,
    );
  });

  it("preserves a locked Label's stored format when renaming its Net", () => {
    const project = createEmptyProject("locked-claim", "Locked label");
    const document = project.documents[0]!;
    document.nets.push({ id: "bias", terminals: [] });
    nameLocalNet(document, "bias", "BIAS");
    Object.assign(document.annotations[0]!, {
      locked: true,
      formatOverride: { runs: [{ kind: "text", value: "BIAS" }] },
    });
    expect(planLogicalNetRename(project, document.id, "bias", "VBODY")).toMatch(
      /unlock/i,
    );
  });

  it("renames a legacy literal Label that owns the current claim", () => {
    const project = createEmptyProject("legacy-claim", "Old net label");
    const document = project.documents[0]!;
    document.nets.push({ id: "bias", terminals: [] });
    nameLocalNet(document, "bias", "BIAS");
    const label = document.annotations[0]!;
    delete label.binding;
    label.content = { runs: [{ kind: "text", value: "BIAS" }] };
    const edits = planLogicalNetRename(project, document.id, "bias", "VBODY");
    if (typeof edits === "string") throw new Error(edits);
    const result = executeProjectTransaction(project, {
      transactionId: "rename-old-label",
      projectId: project.id,
      expectedStructureRevision: project.structureRevision,
      actor: { kind: "human", id: "test" },
      edits,
    });
    if (!result.ok) throw new Error(result.error.message);
    const updated = result.project.documents[0]!;
    expect(updated.annotations[0]).toMatchObject({
      binding: { kind: "net-name", netId: "bias" },
      formatOverride: { runs: [{ kind: "text", value: "VBODY" }] },
    });
    expect(resolveDocumentLogicalNets(updated).byId.get("bias")?.name).toBe(
      "VBODY",
    );
  });

  it("renames the global logical Net across Cells and leaves a local namesake alone", () => {
    const project = createEmptyProject("rename-global", "Rename global", "top");
    const top = project.documents[0]!;
    const other = createEmptyDocument("other", "Other");
    const local = createEmptyDocument("local", "Local");
    project.documents.push(other, local);
    addSupply(top, "V1", "top-supply");
    addSupply(other, "V2", "other-supply");
    local.nets.push({ id: "local-vdd", terminals: [] });
    nameLocalNet(local, "local-vdd", "VDD");
    const edits = planLogicalNetRename(project, top.id, "top-supply", "AVDD");
    if (typeof edits === "string") throw new Error(edits);
    const result = executeProjectTransaction(project, {
      transactionId: "global-rename",
      projectId: project.id,
      expectedStructureRevision: project.structureRevision,
      actor: { kind: "human", id: "test" },
      edits,
    });
    if (!result.ok) throw new Error(result.error.message);
    expect(
      result.project.documents.map((document) =>
        resolveDocumentLogicalNets(document).groups.map(({ name, scope }) => [
          name,
          scope,
        ]),
      ),
    ).toEqual([[["AVDD", "global"]], [["AVDD", "global"]], [["VDD", "local"]]]);
    expect(result.project.documents.map((document) => document.nets)).toEqual(
      project.documents.map((document) => document.nets),
    );
  });

  it("renames one supply owner without renaming its peers", () => {
    const document = createEmptyDocument("main", "Main");
    addSupply(document, "V1", "net-v1");
    addSupply(document, "V2", "net-v2");

    const planned = planElectricalMarkerRename(document, "V1", "AVDD");
    expect(planned.status).toBe("ready");
    if (planned.status !== "ready") return;
    const result = gateRoutingOperationPlan(document, planned.plan, {
      symbolResolver: resolver,
    });
    if (!result.ok) throw new Error(result.message);
    const logical = resolveDocumentLogicalNets(result.evaluated.finalDocument);
    const nameOf = (instanceId: string) => {
      const net = result.evaluated.finalDocument.nets.find((candidate) =>
        candidate.terminals.some(
          (terminal) => terminal.instanceId === instanceId,
        ),
      )!;
      return logical.byBaseNetId.get(net.id)?.name;
    };
    expect(nameOf("V1")).toBe("AVDD");
    expect(nameOf("V2")).toBe("VDD");
  });

  it("keeps a supply label's stored look in step with a marker rename", () => {
    const document = createEmptyDocument("main", "Main");
    addSupply(document, "V1", "net-v1");
    addSupplyLabel(document, "V1", "net-v1");
    const labelFormat = (renamed: string) => {
      const planned = planElectricalMarkerRename(document, "V1", renamed);
      if (planned.status !== "ready") throw new Error(planned.status);
      const result = gateRoutingOperationPlan(document, planned.plan, {
        symbolResolver: resolver,
      });
      if (!result.ok) throw new Error(result.message);
      return result.evaluated.finalDocument.annotations.find(
        (annotation) => annotation.id === "power-label-v1",
      )?.formatOverride;
    };
    expect(labelFormat("VCC")).toEqual(supplyLabelFormat("VCC"));
    // No V-led spelling: the label falls back to the ordinary name rules.
    expect(labelFormat("AVDD")).toBeUndefined();
  });
});
