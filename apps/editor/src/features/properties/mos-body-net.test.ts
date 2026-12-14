import { executeTransaction } from "@icm/edit-engine";
import {
  resolveCommittedDocumentLogicalNets,
  resolveMosBulkConnection,
} from "@icm/derived";
import { createEmptyDocument, type SchematicDocument } from "@icm/model";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";
import { describe, expect, it } from "vitest";
import { logicalNetChoices } from "../logical-net-choices";
import { mosBodyNetChoice, planMosBodyNet } from "./mos-body-net";

const resolver = new InMemorySymbolResolver(builtInSymbols);

function cell(): SchematicDocument {
  const document = createEmptyDocument("main", "Main");
  for (const [id, x] of [
    ["M1", 100],
    ["M2", 220],
  ] as const)
    document.instances.push({
      id,
      symbolId: "pmos",
      symbolVariantId: "textbook-3terminal",
      mosBulkBinding: { origin: "cell-default", netId: "net-vdd" },
      placement: { position: { x, y: 100 }, rotation: 0, mirror: "none" },
    });
  document.nets.push(
    {
      id: "net-vdd",
      terminals: [
        { instanceId: "M1", pinName: "B" },
        { instanceId: "M2", pinName: "B" },
      ],
    },
    { id: "net-bias", terminals: [] },
    // An unnamed node with a drain on it, which a body may also be tied to.
    { id: "net-unnamed-body", terminals: [{ instanceId: "M2", pinName: "D" }] },
  );
  for (const [netId, name] of [
    ["net-vdd", "VDD"],
    ["net-bias", "VBN"],
  ] as const) {
    document.annotations.push({
      id: `label-${name}`,
      kind: "net-label",
      binding: { kind: "net-name", netId },
      netId,
      anchor: { kind: "free", position: { x: 0, y: 0 } },
      alignment: "start",
      rotation: 0,
      locked: false,
    });
    document.connectivityEvidence.push({
      id: `claim-${name}`,
      kind: "name-claim",
      netId,
      name,
      owner: { kind: "net-label", annotationId: `label-${name}` },
      scope: "local",
    });
  }
  document.mosBulkDefaults = { pmosNetId: "net-vdd" };
  return document;
}

function choose(
  document: SchematicDocument,
  ids: string[],
  netId: string | null,
) {
  const result = executeTransaction(
    document,
    {
      transactionId: `body-${netId}`,
      documentId: document.id,
      expectedRevision: document.revision,
      actor: { kind: "human", id: "test" },
      edits: planMosBodyNet(document, ids, netId),
    },
    { symbolResolver: resolver },
  );
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.document;
}

const choice = (document: SchematicDocument, ids: string[]) =>
  mosBodyNetChoice(
    {
      document,
      logicalNets: resolveCommittedDocumentLogicalNets(document),
      netChoices: logicalNetChoices(document),
      resolver,
    },
    document.instances.filter((instance) => ids.includes(instance.id)),
  );

/** A MOS a netlist placed with no fourth node: export puts B on the default. */
function withImportedBody(document: SchematicDocument): SchematicDocument {
  document.instances.push({
    id: "M3",
    symbolId: "pmos",
    symbolVariantId: "textbook-3terminal",
    sourceRef: {
      fileId: "main-spi",
      start: { offset: 0, line: 1, column: 1 },
      end: { offset: 1, line: 1, column: 2 },
    },
    placement: { position: { x: 340, y: 100 }, rotation: 0, mirror: "none" },
  });
  return document;
}

describe("MOS body Net choice", () => {
  it("offers the Cell default and named Nets by name, never by Net id", () => {
    const offered = choice(cell(), ["M1", "M2"]);
    expect(offered?.label).toBe("VDD");
    expect(offered?.options).toEqual([
      { netId: null, label: "Cell default · VDD", current: true },
      { netId: "net-bias", label: "VBN", current: false },
      { netId: "net-vdd", label: "VDD", current: false },
    ]);
  });

  it("ties every selected body to one Net and returns them to the default", () => {
    const tied = choose(cell(), ["M1", "M2"], "net-bias");
    for (const id of ["M1", "M2"])
      expect(resolveMosBulkConnection(tied, id)).toMatchObject({
        status: "instance-override",
        net: { id: "net-bias" },
      });
    const offered = choice(tied, ["M1", "M2"]);
    expect(offered?.label).toBe("VBN");
    expect(offered?.options.filter(({ current }) => current)).toEqual([
      { netId: "net-bias", label: "VBN", current: true },
    ]);

    // One body already back on the default is left out of the next change
    // instead of refusing it.
    const back = choose(choose(tied, ["M1"], null), ["M1", "M2"], null);
    for (const id of ["M1", "M2"])
      expect(resolveMosBulkConnection(back, id)).toMatchObject({
        status: "cell-default",
        net: { id: "net-vdd" },
      });
  });

  it("says when the selected bodies differ or sit on an unnamed Net", () => {
    const mixed = choice(choose(cell(), ["M1"], "net-bias"), ["M1", "M2"]);
    expect(mixed?.label).toBe("Several Nets");
    expect(mixed?.options.some(({ current }) => current)).toBe(false);

    const lone = choice(choose(cell(), ["M1"], "net-unnamed-body"), ["M1"]);
    expect(lone?.label).toBe("Unnamed Net");
    expect(lone?.options.map(({ netId }) => netId)).not.toContain(
      "net-unnamed-body",
    );
  });

  it("reads an imported body where export puts it, already on the default", () => {
    const offered = choice(withImportedBody(cell()), ["M3"]);
    expect(offered).toMatchObject({
      terminal: "M3.B",
      label: "VDD",
      status: "cell-default",
    });
    expect(offered?.options[0]).toEqual({
      netId: null,
      label: "Cell default · VDD",
      current: true,
    });
  });

  it("returns bodies to the default past one with no Net or binding to clear", () => {
    const tied = choose(withImportedBody(cell()), ["M1"], "net-bias");
    const offered = choice(tied, ["M1", "M3"]);
    expect(offered?.terminal).toBe("2 MOS bodies");
    const back = choose(tied, ["M1", "M3"], null);
    expect(resolveMosBulkConnection(back, "M1")).toMatchObject({
      status: "cell-default",
      net: { id: "net-vdd" },
    });
    expect(
      back.instances.find(({ id }) => id === "M3")?.mosBulkBinding,
    ).toBeUndefined();
  });

  it("leaves out a body whose B is marked unconnected", () => {
    const document = cell();
    delete document.instances[1]!.mosBulkBinding;
    document.nets[0]!.terminals = [{ instanceId: "M1", pinName: "B" }];
    document.noConnects.push({
      id: "nc-m2-b",
      endpoint: { kind: "terminal", instanceId: "M2", pinName: "B" },
    });
    expect(choice(document, ["M1", "M2"])).toMatchObject({
      instanceIds: ["M1"],
      terminal: "M1.B",
    });
  });
});
