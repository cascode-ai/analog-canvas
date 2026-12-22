import { describe, expect, it } from "vitest";
import { createAgentCircuitService } from "@icm/agent-adapter";
import {
  buildProjectConnectivityIndex,
  diagnoseVisualQuality,
  resolveEndpointConnection,
  resolveMosBulkConnection,
} from "@icm/derived";
import { proposePlacementContact } from "@icm/edit-engine";
import {
  createEmptyProject,
  roleLabelFormat,
  routeEndpoints,
} from "@icm/model";
import { createDesignNetlistExport } from "@icm/netlist";
import { renderDocumentSvg } from "@icm/render-svg";
import {
  InMemorySymbolResolver,
  builtInSymbols,
  createProjectHierarchicalSymbols,
  hierarchicalSymbolId,
} from "@icm/symbols";
import { AgentSessionClient } from "../../../../packages/agent-client/src/session-client";
import { FakeAgentHttp } from "../../../../packages/agent-client/src/test-support/fake-relay";
import { EditorDocumentController } from "../document/document-controller";
import { planPlacedCellPin } from "../features/component-insert/cell-pin-placement";
import { createAgentSemanticIntentHandler } from "./agent-semantic-intent-handler";
import { BrowserAgentHost } from "./browser-agent-host";

/**
 * One editor, reached by an Agent client that sends it action lists. Given
 * `fitDocument`, the session may steer the view: the editor's own semantic
 * handler takes its requests, and the view's fit is that callback.
 */
async function editor(
  view: { fitDocument?: (documentId: string) => void } = {},
) {
  const project = createEmptyProject("project-1", "Action plan");
  project.documents[0]!.id = "main";
  project.topDocumentId = "main";
  const controller = new EditorDocumentController(project);
  const fitDocument = view.fitDocument;
  const service = createAgentCircuitService({
    agentId: "test",
    host: new BrowserAgentHost(
      controller,
      undefined,
      fitDocument
        ? (request) =>
            createAgentSemanticIntentHandler({
              project: controller.project,
              resolver: controller.resolver,
              connectivityIndex: buildProjectConnectivityIndex(
                controller.project,
                controller.resolver,
              ),
              navigateToLocator: () => {},
              fitDocument,
              clearFocus: () => {},
              highlightNet: () => {},
            })(request)
        : undefined,
    ),
    permissions: {
      snapshot: true,
      render: true,
      sourceSpans: false,
      semanticControl: fitDocument !== undefined,
      edit: { geometry: true, connectivity: true, presentation: true },
    },
  });
  const http = new FakeAgentHttp();
  http.circuitHandler = async ({ request }) => service.handle(request);
  const client = new AgentSessionClient({ http });
  await client.connect("session-1.code");
  const instance = (reference: string) =>
    controller.document.instances.find((item) => item.reference === reference);
  return { controller, client, http, instance };
}

const place = (
  symbol: string,
  reference: string,
  x: number,
  parameters?: Record<string, string>,
) => ({
  kind: "place-component",
  symbol,
  reference,
  position: { x, y: 100 },
  ...(parameters ? { parameters } : {}),
});
const pin = (instance: string, name: string) => ({
  kind: "pin",
  instance,
  pin: name,
});

describe("the editor plans an Agent's action list", () => {
  it("places, wires and names a new Net from the same action list", async () => {
    const { controller, client, http } = await editor();
    const actions = [
      {
        kind: "place-components",
        instances: [
          {
            id: "transistor",
            symbolId: "nmos",
            reference: "M1",
            placement: {
              position: { x: 300, y: 200 },
              rotation: 0,
              mirror: "none",
            },
          },
        ],
      },
      {
        kind: "connect",
        from: pin("M1", "G"),
        to: { kind: "point", x: 160, y: 200 },
      },
      {
        kind: "add-label",
        target: {
          kind: "pin",
          instance: { kind: "instance", id: "transistor" },
          pin: "G",
        },
        text: "vb",
      },
    ];
    const before = controller.project;
    const refused = await client.applyActions([
      ...actions.slice(0, 2),
      { ...actions[2], target: pin("M1", "S") },
    ]);
    expect(refused).toMatchObject({ ok: false, actionIndex: 2 });
    expect(controller.project).toEqual(before);
    const report = await client.applyActions(actions);
    expect(report.ok, report.message).toBe(true);
    expect(controller.document.connectivityEvidence).toContainEqual(
      expect.objectContaining({
        kind: "name-claim",
        netId: controller.document.routes[0]!.netId,
        name: "vb",
      }),
    );
    expect((await client.applyActions([{ kind: "undo" }])).ok).toBe(true);
    expect(controller.document.instances).toEqual([]);
    expect(controller.document.routes).toEqual([]);
    expect(
      http.circuitCalls.some(
        ({ request }) =>
          request.operation === "snapshot" &&
          request.projection !== "bootstrap",
      ),
    ).toBe(false);
  });

  it(
    "keeps repeated medium-document edits to one dispatch each",
    { timeout: 30_000 },
    async () => {
      const { controller, client, http, instance } = await editor();
      const started = performance.now();
      // Placement expands to several edits per device; stay within the
      // existing atomic edit budget instead of asking to raise it for a probe.
      for (let start = 0; start < 120; start += 20) {
        const placed = await client.applyActions(
          Array.from({ length: 20 }, (_, i) =>
            place("resistor", `R${start + i + 1}`, 100 + (start + i) * 200),
          ),
        );
        expect(placed.ok, placed.message).toBe(true);
      }
      const calls = http.circuitCalls.length;
      const revision = controller.document.revision;
      const samples: number[] = [];
      for (let i = 0; i < 16; i++) {
        const before = performance.now();
        const result = await client.applyActions([
          {
            kind: "set-property",
            target: { kind: "instance", reference: "R1" },
            set: { value: `${i + 100}k` },
          },
        ]);
        samples.push(performance.now() - before);
        expect(result.ok, result.message).toBe(true);
      }
      expect(
        http.circuitCalls.slice(calls).map(({ request }) => request.operation),
      ).toEqual(Array(16).fill("transact"));
      expect(controller.document.revision).toBe(revision + 16);
      expect(instance("R1")?.netlist?.parameters.value).toBe("115k");
      // Evidence, not a machine-specific performance gate or network estimate.
      console.info(
        JSON.stringify({
          probe: "120-device-16-edits",
          setupAndEditsMs: Math.round(performance.now() - started),
          editMs: samples.map(Math.round),
        }),
      );
    },
  );
  // Ten calls through the live editor, the first loading it cold: beside a
  // busy run it outlasts 5 s.
  it(
    "places, wires, edits, labels, moves, deletes and steps history, the client never reading the Document",
    { timeout: 30_000 },
    async () => {
      const { controller, client, http, instance } = await editor();
      const apply = async (actions: unknown[]) => {
        const report = await client.applyActions(actions);
        expect(report.ok, report.message).toBe(true);
        return report;
      };
      await apply([
        place("resistor", "R1", 100, { value: "1k" }),
        place("resistor", "R2", 300),
        place("nmos", "M1", 500),
      ]);
      expect(instance("R1")?.netlist?.parameters).toMatchObject({
        value: "1k",
      });
      const routes = controller.document.routes.length;
      await apply([
        { kind: "connect", from: pin("R1", "2"), to: pin("R2", "1") },
      ]);
      await apply([
        { kind: "connect", from: pin("R2", "2"), to: pin("M1", "D") },
        { kind: "connect", from: pin("M1", "S"), to: pin("R1", "1") },
      ]);
      expect(controller.document.routes.length).toBeGreaterThan(routes);
      const r1 = instance("R1")!.id;
      await apply([
        {
          kind: "set-reference",
          target: { kind: "instance", reference: "R1" },
          reference: "R9",
        },
        {
          kind: "set-property",
          target: { kind: "instance", reference: "R2" },
          set: { value: "2k" },
        },
        {
          kind: "rotate",
          target: { kind: "instance", reference: "R2" },
          rotation: 90,
        },
      ]);
      expect(instance("R1")).toBeUndefined();
      expect(instance("R9")?.id).toBe(r1);
      expect(instance("R2")?.netlist?.parameters).toMatchObject({
        value: "2k",
      });
      expect(instance("R2")?.placement?.rotation).toBe(90);
      expect(
        (
          await apply([
            { kind: "add-label", target: pin("R2", "1"), text: "MID" },
          ])
        ).editKinds,
      ).toContain("upsert_schematic_annotation");
      await apply([
        { kind: "annotate", text: "Bias", position: { x: 100, y: 400 } },
      ]);
      // Free text is a drafting object.
      expect(JSON.stringify(controller.document.drafting?.objects)).toContain(
        "Bias",
      );
      await apply([
        {
          kind: "move",
          target: { kind: "instance", reference: "M1" },
          position: { x: 700, y: 100 },
        },
      ]);
      expect(instance("M1")?.placement?.position.x).toBe(700);
      await apply([
        { kind: "delete", target: { kind: "instance", reference: "R9" } },
      ]);
      expect(instance("R9")).toBeUndefined();
      await apply([{ kind: "undo" }]);
      expect(instance("R9")?.id).toBe(r1);
      await apply([{ kind: "redo" }]);
      expect(instance("R9")).toBeUndefined();
      // The editor reads the Document itself: past the first call's revision
      // bootstrap, the client never asks for it.
      expect(
        http.circuitCalls.filter(
          ({ request }) =>
            request.operation === "snapshot" &&
            request.projection !== "bootstrap",
        ),
      ).toEqual([]);
    },
  );

  it("names a normalized instance by its Reference and suggests it for the drawn alias", async () => {
    const { controller, client, instance } = await editor();
    const initial = controller.project;
    const placement = { ...place("inverter", "INV1", 100), id: "inv" };
    const move = {
      kind: "move",
      target: { kind: "instance", reference: "INV1" },
      position: { x: 200, y: 100 },
    };
    const invalid = await client.applyActions([placement, move]);
    expect(invalid).toMatchObject({ ok: false, actionIndex: 1 });
    expect(invalid.message).toMatch(/display alias.*XINV1.*inv/u);
    expect(controller.project).toEqual(initial);
    const valid = await client.applyActions([
      placement,
      { ...move, target: { kind: "instance", reference: "XINV1" } },
    ]);
    expect(valid.ok, valid.message).toBe(true);
    expect(instance("XINV1")?.placement?.position).toEqual({ x: 200, y: 100 });
  });

  it("places short-stub labels at their open ends by Pin or Net and respects explicit alignment", async () => {
    const { controller, client, instance } = await editor();
    const actions: unknown[] = [100, 160, 220, 280].map((y, index) => ({
      ...place("nmos", `M${index + 1}`, 200),
      position: { x: 200, y },
    }));
    const placed = await client.applyActions(actions);
    expect(placed.ok, placed.message).toBe(true);
    const points = [100, 160, 220, 280].map((y, index) => {
      const part = instance(`M${index + 1}`)!;
      const gate = resolveEndpointConnection(
        controller.document,
        controller.resolver,
        { kind: "terminal", instanceId: part.id, pinName: "G" },
      )!.gridLanding;
      return { x: gate.x - 30, y };
    });
    const wired = await client.applyActions(
      points.map((point, index) => ({
        kind: "connect",
        from: pin(`M${index + 1}`, "G"),
        to: { kind: "point", ...point },
      })),
    );
    expect(wired.ok, wired.message).toBe(true);
    const netId = controller.document.routes[0]!.netId;
    const labelled = await client.applyActions(
      points.map((_, index) => ({
        kind: "add-label",
        target:
          index === 0 ? { kind: "net", id: netId } : pin(`M${index + 1}`, "G"),
        text: `sig${index}`,
        ...(index === 3 ? { alignment: "end" } : {}),
      })),
    );
    expect(labelled.ok, labelled.message).toBe(true);
    const labels = controller.document.annotations.filter(
      ({ kind }) => kind === "net-label",
    );
    expect(labels).toHaveLength(4);
    for (const [index, label] of labels.entries()) {
      expect(label.alignment).toBe(index === 3 ? "end" : "middle");
      expect(label.anchor).toMatchObject({
        t: 1,
        fallbackPosition: { x: points[index]!.x },
      });
    }
  });

  it("keeps dependent wires together across a large mixed action batch", async () => {
    const { controller, client } = await editor();
    const independentWires = Array.from({ length: 63 }, (_, index) => ({
      kind: "connect",
      from: { kind: "point", x: 20 + index * 30, y: 100 },
      to: { kind: "point", x: 30 + index * 30, y: 100 },
    }));
    const result = await client.applyActions([
      { kind: "annotate", text: "Tap bank", position: { x: 40, y: 60 } },
      ...independentWires,
      {
        kind: "connect",
        from: { kind: "point", x: 200, y: 400 },
        to: { kind: "wire-at", point: { x: 200, y: 300 } },
      },
      {
        kind: "connect",
        from: { kind: "point", x: 100, y: 300 },
        to: { kind: "point", x: 300, y: 300 },
      },
    ]);
    expect(result.ok, result.message).toBe(true);
    expect(controller.document.nets).toHaveLength(64);
  });

  it("leaves room for three Net labels on a three-input gate without an external fan-out", async () => {
    const { controller, client, instance } = await editor();
    const placed = await client.applyActions([
      place("and-gate-3-wide", "X1", 200),
    ]);
    expect(placed.ok, placed.message).toBe(true);
    const pins = ["A", "B", "C"].map((name) => ({
      name,
      landing: resolveEndpointConnection(
        controller.document,
        controller.resolver,
        { kind: "terminal", instanceId: instance("X1")!.id, pinName: name },
      )!.gridLanding,
    }));
    expect(pins.map(({ landing }) => landing.y)).toEqual([80, 100, 120]);
    const labelled = await client.applyActions(
      pins.flatMap(({ name, landing }) => [
        {
          kind: "connect",
          from: pin("X1", name),
          to: { kind: "point", x: landing.x - 30, y: landing.y },
        },
        { kind: "add-label", target: pin("X1", name), text: `vin${name}` },
      ]),
    );
    expect(labelled.ok, labelled.message).toBe(true);
    expect(
      labelled.diagnostics?.some(
        ({ code }) => code === "VISUAL_LABEL_OVERLAP",
      ) ?? false,
    ).toBe(false);
    expect(
      controller.document.annotations.filter(
        ({ kind }) => kind === "net-label",
      ),
    ).toHaveLength(3);
  });

  it("places a Net label at a fixed position and reports visual clashes in a successful receipt", async () => {
    const { controller, client } = await editor();
    const point = { x: 180, y: 284 };
    const result = await client.applyActions([
      {
        kind: "connect",
        from: { kind: "point", x: 100, y: 260 },
        to: { kind: "point", x: 300, y: 260 },
      },
      {
        kind: "annotate",
        text: "OVERLAP",
        position: point,
        alignment: "middle",
      },
    ]);
    expect(result.ok, result.message).toBe(true);
    const netId = controller.document.routes[0]!.netId;
    const labelled = await client.applyActions([
      {
        kind: "add-label",
        target: { kind: "net", id: netId },
        text: "vb",
        position: point,
        placement: "fixed",
      },
    ]);
    expect(labelled.ok, labelled.message).toBe(true);
    const label = controller.document.annotations.find(
      ({ kind }) => kind === "net-label",
    )!;
    expect(label.anchor).toEqual({ kind: "free", position: point });
    expect(label.netId).toBe(netId);
    expect(labelled.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "NET_LABEL_PLACED",
        parameters: expect.objectContaining({
          annotationId: label.id,
          x: 180,
          y: 284,
        }),
      }),
    );
    expect(labelled.diagnosticDelta?.added).toContainEqual(
      expect.objectContaining({
        code: "VISUAL_LABEL_OVERLAP",
        severity: "warning",
        objectIds: expect.arrayContaining([label.id]),
      }),
    );
  });

  it("refuses a list in the editor, naming the action it concerns", async () => {
    const { controller, client } = await editor();
    expect(
      (
        await client.applyActions([
          place("resistor", "R1", 100),
          place("resistor", "R2", 300),
        ])
      ).ok,
    ).toBe(true);
    const before = structuredClone(controller.document);
    const refusals: [unknown[], Record<string, unknown>][] = [
      [
        [{ kind: "explode" }],
        {
          stage: "compile",
          code: "ACTION_COMPILE_FAILED",
          actionIndex: 0,
          actionKind: "schema",
        },
      ],
      [
        [
          {
            kind: "set-property",
            target: { kind: "instance", reference: "R404" },
            set: { value: "1k" },
          },
        ],
        {
          stage: "compile",
          code: "ACTION_COMPILE_FAILED",
          actionIndex: 0,
          actionKind: "set-property",
        },
      ],
      [
        // Two transactions: the second fails, so the placement goes too.
        [
          place("resistor", "R3", 500),
          {
            kind: "connect",
            from: pin("R1", "2"),
            to: { kind: "net", net: "Vout" },
          },
        ],
        {
          stage: "commit",
          code: "EDIT_PRECONDITION",
          actionIndex: 1,
          actionKind: "connect",
        },
      ],
      [
        // Only the editor knows where R5's pin anchor lands: R5 has no Z.
        [
          place("resistor", "R4", 700),
          {
            kind: "place-component",
            symbol: "resistor",
            reference: "R5",
            pinAnchor: { pinName: "Z", position: { x: 900, y: 100 } },
          },
        ],
        { stage: "commit", actionIndex: 1, actionKind: "place-component" },
      ],
      [
        [{ kind: "focus", intent: { kind: "fit-document" } }],
        { stage: "commit", code: "PERMISSION_DENIED" },
      ],
    ];
    for (const [actions, expected] of refusals) {
      const report = await client.applyActions(actions);
      expect(report).toMatchObject({ ok: false, ...expected });
      if (typeof expected.actionIndex === "number")
        expect(report.message).toMatch(
          new RegExp(`^actions\\[${expected.actionIndex}\\]`),
        );
      expect(controller.document).toEqual(before);
    }
  });

  it("refuses a list with every independent problem in one reply", async () => {
    const { controller, client } = await editor();
    const before = structuredClone(controller.document);
    const report = await client.applyActions([
      place("resistor", "R1", 100),
      place("capacitor", "C1", 300, { c: "1p" }),
      place("inductor", "L1", 500, { l: "1n" }),
      place("resistor", "R2", 700),
      place("current-source", "I1", 900, { value: "1m" }),
      { ...place("resistor", "R3", 1100), position: { x: 1105, y: 100 } },
      // C1 was refused: this wire would only repeat that.
      { kind: "connect", from: pin("R1", "2"), to: pin("C1", "1") },
      { kind: "connect", from: pin("R1", "1"), to: pin("R2", "X") },
    ]);
    expect(report).toMatchObject({
      ok: false,
      stage: "compile",
      code: "ACTION_COMPILE_FAILED",
      actionIndex: 1,
      actionKind: "place-component",
    });
    expect(report.message).toMatch(/^actions\[1\] \(place-component\): /u);
    expect(report.message).toMatch(/5 more actions are refused; see issues/u);
    const issues = report.issues!;
    expect(issues.map((issue) => issue.actionIndex)).toEqual([
      1, 2, 4, 5, 6, 7,
    ]);
    expect(issues[0]!.message).toBe(report.message!.split(" (and ")[0]);
    expect(issues[1]!.message).toContain('Unknown parameter "l"');
    expect(issues[2]!.message).toContain('Unknown parameter "value"');
    expect(issues[3]!.message).toContain("off the placement grid");
    expect(issues[4]).toMatchObject({ actionKind: "connect", dependsOn: 1 });
    expect(issues[5]!.message).toContain('has no pin "X"');
    expect(issues[5]!.dependsOn).toBeUndefined();
    expect(controller.document).toEqual(before);
  });

  it("wires a ground and each of two VDD markers by the IDs the Agent gave them (#1515)", async () => {
    const { controller, client } = await editor();
    const byId = (id: string, name: string) => ({
      kind: "pin",
      instance: { kind: "instance", id },
      pin: name,
    });
    const marker = (symbol: string, id: string, x: number, y: number) => ({
      kind: "place-component",
      symbol,
      id,
      position: { x, y },
    });
    const actions = [
      { ...place("nmos", "M1", 300), id: "m-tail" },
      marker("ground", "gnd-tail", 300, 400),
      marker("vdd-port", "vdd-left", 100, -200),
      marker("vdd-port", "vdd-right", 600, -200),
      { kind: "connect", from: pin("M1", "S"), to: byId("gnd-tail", "0") },
      { kind: "connect", from: byId("vdd-left", "P"), to: pin("M1", "D") },
      {
        kind: "connect",
        from: byId("vdd-right", "P"),
        to: { kind: "point", x: 600, y: -100 },
      },
    ];
    // The wires name parts the list places: two transactions, one call.
    const report = await client.applyActions(actions);
    expect(report.ok, report.message).toBe(true);
    const netOf = (instanceId: string, pinName: string) =>
      controller.document.nets.find((net) =>
        net.terminals.some(
          (terminal) =>
            terminal.instanceId === instanceId && terminal.pinName === pinName,
        ),
      )?.id;
    expect(netOf("m-tail", "S")).toBe(netOf("gnd-tail", "0"));
    expect(netOf("m-tail", "D")).toBe(netOf("vdd-left", "P"));
    expect(netOf("vdd-right", "P")).toBeDefined();
    // Both markers are named VDD: the name alone picks neither.
    const before = structuredClone(controller.document);
    expect(
      await client.applyActions([
        {
          kind: "connect",
          from: pin("VDD", "P"),
          to: { kind: "point", x: 100, y: -100 },
        },
      ]),
    ).toMatchObject({
      ok: false,
      code: "ACTION_COMPILE_FAILED",
      message:
        'actions[0] (connect): "VDD" names 2 parts (vdd-left, vdd-right); name one by {kind:"instance", id}',
    });
    expect(controller.document).toEqual(before);
  });

  it("draws two power rails and fits the view in one call and one undo, and a third rail in a later call (#1517)", async () => {
    const fits: string[] = [];
    const { controller, client, http } = await editor({
      fitDocument: (documentId) => fits.push(documentId),
    });
    const rail = (name: string, y: number) => ({
      kind: "add-power-rail",
      name,
      start: { x: 0, y },
      end: { x: 400, y },
    });
    const fit = { kind: "focus", intent: { kind: "fit-document" } };
    for (const preview of [
      () => client.applyActions([fit], { dryRunOnly: true }),
      () =>
        client.advancedTransact(
          { semanticIntent: fit.intent },
          { dryRun: true },
        ),
    ]) {
      const result = await preview();
      expect(result).toMatchObject({
        outcome: "preview",
        applied: false,
        undoSteps: 0,
      });
      expect(result.semantic).toBeUndefined();
      expect(fits).toEqual([]);
    }
    const calls = http.circuitCalls.length;
    const both = await client.applyActions([
      rail("VDD", -200),
      rail("VDDA", -400),
      fit,
    ]);
    expect(both.ok, both.message).toBe(true);
    // One transaction: the editor ran both rails as one batch, then fit the
    // view to them.
    expect(
      http.circuitCalls
        .slice(calls)
        .filter(({ request }) => request.operation === "transact"),
    ).toHaveLength(1);
    expect(fits).toEqual(["main"]);
    expect(both.semantic).toMatchObject({
      kind: "fit-document",
      documentId: "main",
    });
    const rails = () =>
      controller.document.routes.filter(
        (route) => route.presentation === "power-rail",
      );
    expect(rails()).toHaveLength(2);
    // Each rail of the batch has IDs of its own, which a rail drawn later
    // does not take again.
    const third = await client.applyActions([rail("VDDB", -600)]);
    expect(third.ok, third.message).toBe(true);
    expect(rails()).toHaveLength(3);
    expect(new Set(controller.document.nets.map((net) => net.id)).size).toBe(
      controller.document.nets.length,
    );
    // A view that cannot show the focus leaves the commit standing.
    const unseen = await client.applyActions([
      rail("VDDC", -800),
      { kind: "focus", intent: { kind: "highlight-net", netId: "net-gone" } },
    ]);
    expect(unseen.ok, unseen.message).toBe(true);
    expect(unseen).toMatchObject({
      outcome: "partial",
      applied: true,
      actionSummary: { accepted: [0], rejected: [1], unattempted: [] },
    });
    expect(rails()).toHaveLength(4);
    expect(unseen.diagnostics).toContainEqual(
      expect.objectContaining({
        code: "OBJECT_NOT_FOUND",
        severity: "warning",
        message: expect.stringMatching(
          /^The edit committed; its focus was not shown: Net net-gone/u,
        ),
      }),
    );
    for (let undo = 0; undo < 3; undo++)
      await client.applyActions([{ kind: "undo" }]);
    expect(rails()).toEqual([]);

    // A session that may not steer the view sends none of such a list.
    const blind = await editor();
    expect(
      await blind.client.applyActions([rail("VDD", -200), fit]),
    ).toMatchObject({ ok: false, code: "PERMISSION_DENIED" });
    expect(blind.controller.document.routes).toEqual([]);
  });

  it("relabels a Net label from plain text in the look a new label gets, natively from a string too (#1521)", async () => {
    const { controller, client } = await editor();
    const apply = async (actions: unknown[]) => {
      const report = await client.applyActions(actions);
      expect(report.ok, report.message).toBe(true);
    };
    await apply([place("resistor", "R1", 100)]);
    await apply([
      {
        kind: "connect",
        from: pin("R1", "2"),
        to: { kind: "point", x: 300, y: 100 },
      },
    ]);
    // OUT has no standard look: the label shows its name as it is.
    await apply([{ kind: "add-label", target: pin("R1", "2"), text: "OUT" }]);
    const label = () =>
      controller.document.annotations.find(
        (annotation) => annotation.kind === "net-label",
      )!;
    const { id, netId } = label();
    expect(label().formatOverride).toBeUndefined();
    // Renamed VB1, it reads V over a B1 subscript, as a new VB1 label does.
    await apply([
      {
        kind: "edit-text",
        target: { kind: "annotation", id },
        text: "VB1",
      },
    ]);
    expect(label().formatOverride).toEqual(
      roleLabelFormat("voltage-node", "VB1"),
    );
    // Native set-net-label takes the name as a plain string.
    await apply([
      { kind: "set-net-label", annotationId: id, netId, text: "OUT" },
    ]);
    expect(label().formatOverride).toBeUndefined();
    await apply([
      { kind: "set-net-label", annotationId: id, netId, text: "VBN" },
    ]);
    expect(label().formatOverride).toEqual(
      roleLabelFormat("voltage-node", "VBN"),
    );
    // RichText still sets a look of its own.
    const own = {
      runs: [
        {
          kind: "span",
          style: "bold",
          children: [{ kind: "text", value: "VBN" }],
        },
      ],
    };
    await apply([
      { kind: "set-net-label", annotationId: id, netId, text: own },
    ]);
    expect(label().formatOverride).toEqual(own);
  });

  it("plans on the Document as a person left it, yet refuses a stale undo", async () => {
    const { controller, client } = await editor();
    expect(
      (
        await client.applyActions([
          place("resistor", "R1", 100),
          place("resistor", "R2", 300),
        ])
      ).ok,
    ).toBe(true);
    // A person marks a pin of R2 after the Agent's call.
    const personMarks = (id: string, pinName: string) => {
      const instance = controller.document.instances.find(
        (item) => item.reference === "R2",
      )!;
      expect(
        controller.transact([
          {
            kind: "add_no_connect",
            noConnect: {
              id,
              endpoint: { kind: "terminal", instanceId: instance.id, pinName },
            },
          },
        ]).ok,
      ).toBe(true);
    };
    personMarks("nc-1", "1");
    // A list that names parts is planned on the Document as it stands.
    const changed = await client.applyActions([
      {
        kind: "set-property",
        target: { kind: "instance", reference: "R1" },
        set: { value: "5k" },
      },
    ]);
    expect(changed.ok, changed.message).toBe(true);
    expect(controller.document.noConnects.map((item) => item.id)).toEqual([
      "nc-1",
    ]);
    personMarks("nc-2", "2");
    // An undo goes as it is, against the revision the Agent last saw.
    expect(await client.applyActions([{ kind: "undo" }])).toMatchObject({
      ok: false,
      code: "STATE_CHANGED",
      actionIndex: 0,
      actionKind: "undo",
    });
    expect(controller.document.noConnects).toHaveLength(2);
  });

  it("plans a list on the Document only with Snapshot permission", () => {
    const project = createEmptyProject("project-1", "No Snapshot");
    project.documents[0]!.id = "main";
    project.topDocumentId = "main";
    const controller = new EditorDocumentController(project);
    const session = (snapshot: boolean) =>
      createAgentCircuitService({
        agentId: "test",
        host: new BrowserAgentHost(controller),
        permissions: {
          snapshot,
          render: false,
          sourceSpans: false,
          semanticControl: false,
          edit: { geometry: true, connectivity: true, presentation: true },
        },
      });
    let request = 0;
    const transact = (
      service: ReturnType<typeof session>,
      actions: unknown[],
    ) =>
      service.handle({
        apiVersion: "3.0",
        requestId: `req-${++request}`,
        operation: "transact",
        documentId: "main",
        transactionId: `txn-${request}`,
        expectedRevision: controller.document.revision,
        dryRun: false,
        actions,
      });
    expect(
      transact(session(true), [place("resistor", "R1", 100)]),
    ).toMatchObject({ ok: true, applied: true });
    const blind = session(false);
    const before = structuredClone(controller.document);
    // Naming a part by Reference reads the Document.
    expect(
      transact(blind, [
        {
          kind: "set-property",
          target: { kind: "instance", reference: "R1" },
          set: { value: "2k" },
        },
      ]),
    ).toMatchObject({ ok: false, error: { code: "PERMISSION_DENIED" } });
    expect(controller.document).toEqual(before);
    // An undo goes as it is, without the Document.
    expect(transact(blind, [{ kind: "undo" }])).toMatchObject({
      ok: true,
      applied: true,
    });
    expect(controller.document.instances).toEqual([]);
  });

  it(
    "draws a moved part's stretched wires clear of other parts and pins (#1344)",
    { timeout: 30_000 },
    async () => {
      // A 2-bit flash ADC: a ladder R4–R1, three comparators each taking a
      // tap on IN− and vin on IN+. X3 is typed two grid steps higher and X1
      // two lower. X1's IN− bend slid down along R1, so the wire seemed to
      // leave from R1's middle, and X3's IN+ came to lie on its own IN− wire.
      const { controller, client } = await editor();
      const apply = async (actions: unknown[]) => {
        const report = await client.applyActions(actions);
        expect(report.ok, report.message).toBe(true);
      };
      const at = (symbol: string, reference: string, x: number, y: number) => ({
        kind: "place-component",
        symbol,
        reference,
        position: { x, y },
      });
      await apply([
        ...["R4", "R3", "R2", "R1"].map((reference, index) =>
          at("resistor", reference, 0, -120 + 60 * index),
        ),
        ...["X3", "X2", "X1"].map((reference, index) =>
          at("comparator", reference, 120, -90 + 60 * index),
        ),
        {
          kind: "place-component",
          symbol: "port",
          reference: "vin",
          pinAnchor: { pinName: "P", position: { x: -60, y: 130 } },
          direction: "input",
        },
      ]);
      const id = (reference: string) =>
        controller.document.instances.find(
          (item) =>
            item.reference === reference ||
            controller.document.netlist?.terminals.some(
              (terminal) =>
                terminal.name === reference &&
                terminal.interfaceInstanceIds?.includes(item.id),
            ),
        )!.id;
      const net = (...pins: [string, string][]) =>
        apply([
          {
            kind: "route-net",
            target: {
              kind: "pins",
              pins: pins.map(([reference, pinName]) => ({
                instanceId: id(reference),
                pinName,
              })),
            },
          },
        ]);
      await net(["R4", "2"], ["R3", "1"], ["X3", "IN-"]);
      await net(["R3", "2"], ["R2", "1"], ["X2", "IN-"]);
      await net(["R2", "2"], ["R1", "1"], ["X1", "IN-"]);
      await net(["vin", "P"], ["X1", "IN+"], ["X2", "IN+"], ["X3", "IN+"]);
      const joined = () =>
        controller.document.nets
          .map((item) =>
            item.terminals
              .map(
                (terminal) =>
                  `${controller.document.instances.find((part) => part.id === terminal.instanceId)?.reference}.${terminal.pinName}`,
              )
              .sort()
              .join(" "),
          )
          .filter(Boolean)
          .sort();
      const before = joined();

      await apply([
        {
          kind: "move",
          target: { kind: "instance", reference: "X3" },
          position: { x: 120, y: -130 },
        },
        {
          kind: "move",
          target: { kind: "instance", reference: "X1" },
          position: { x: 120, y: 70 },
        },
      ]);

      expect(joined()).toEqual(before);
      const findings = diagnoseVisualQuality(
        controller.document,
        new InMemorySymbolResolver(builtInSymbols),
      ).map((finding) => finding.code);
      expect(findings).not.toContain("VISUAL_WIRE_THROUGH_SYMBOL");
      expect(findings).not.toContain("VISUAL_TERMINAL_ON_FOREIGN_ROUTE");
    },
  );
  it("ties a PMOS body with no Net to its own source in one connect (#1302)", async () => {
    const { controller, client, instance } = await editor();
    const apply = async (actions: unknown[]) => {
      const report = await client.applyActions(actions);
      expect(report.ok, report.message).toBe(true);
    };
    await apply([place("pmos", "MP", 100), place("resistor", "R1", 400)]);
    await apply([
      { kind: "connect", from: pin("MP", "S"), to: pin("R1", "1") },
    ]);
    const mp = instance("MP")!;
    expect(mp.symbolVariantId).toBe("textbook-3terminal");
    const findings = () =>
      createDesignNetlistExport(controller.project, {
        format: "spice",
      }).diagnostics.filter((item) => item.code === "MOS_BODY_DEFAULT_SUPPLY");
    // Nothing drawn says where the body goes, so the netlist gives it VDD
    // and says so.
    expect(resolveMosBulkConnection(controller.document, mp.id)?.status).toBe(
      "unresolved",
    );
    expect(findings().map((item) => item.objectIds)).toEqual([[mp.id]]);
    await apply([
      { kind: "connect", from: pin("MP", "B"), to: pin("MP", "S") },
    ]);
    const netOf = (pinName: string) =>
      controller.document.nets.find((net) =>
        net.terminals.some(
          (terminal) =>
            terminal.instanceId === mp.id && terminal.pinName === pinName,
        ),
      )?.id;
    expect(netOf("B")).toBeDefined();
    expect(netOf("B")).toBe(netOf("S"));
    expect(resolveMosBulkConnection(controller.document, mp.id)?.status).toBe(
      "explicit",
    );
    // Drawn as the GUI's Draw bulk connection draws it.
    expect(
      controller.document.routes.filter(
        (route) => route.presentation === "bulk-dashed",
      ),
    ).toHaveLength(1);
    expect(findings()).toEqual([]);
  });

  it("draws a body wire to a bias Net exactly along the via points it is given (#1514)", async () => {
    const { controller, client } = await editor();
    const apply = async (actions: unknown[]) => {
      const report = await client.applyActions(actions);
      expect(report.ok, report.message).toBe(true);
      return report;
    };
    await apply([place("nmos", "M1", 100)]);
    await apply([
      {
        kind: "connect",
        from: { kind: "point", x: 40, y: 180 },
        to: { kind: "point", x: 240, y: 180 },
      },
    ]);
    const bias = controller.document.routes[0]!.netId;
    // A stub out of the channel, then down to the Net: the body leaves its
    // landing (100,100) east and meets the Net where the stub's end is
    // nearest it.
    const tied = await apply([
      {
        kind: "connect",
        from: pin("M1", "B"),
        to: { kind: "net", net: bias },
        via: [{ x: 120, y: 100 }],
      },
    ]);
    const body = controller.document.routes.find(
      (route) => route.presentation === "bulk-dashed",
    )!;
    expect(
      tied.resolvedRoutes?.find((route) => route.routeId === body.id)?.polyline,
    ).toEqual([
      { x: 96, y: 100 },
      { x: 120, y: 100 },
      { x: 120, y: 180 },
    ]);
    expect(
      controller.document.nets.find((net) =>
        net.terminals.some((terminal) => terminal.pinName === "B"),
      )?.id,
    ).toBe(body.netId);
  });

  /**
   * sram6t drawn as a textbook draws it, bl and wl left, blb right, VDD
   * above and VSS below, placed once in the top Cell as X1 and wired to the
   * top Cell's own Pins VDD, VSS, bl, blb and wl0.
   */
  async function sramArray() {
    const harness = await editor();
    const { controller, client } = harness;
    const apply = async (actions: unknown[], documentId?: string) => {
      const report = await client.applyActions(
        actions,
        documentId ? { documentId } : {},
      );
      expect(report.ok, report.message).toBe(true);
      return report;
    };
    const port = (reference: string, x: number, y: number, right = false) => ({
      kind: "place-component",
      symbol: "port",
      reference,
      position: { x, y },
      direction: "inout",
      ...(right ? { mirror: "horizontal" } : {}),
    });
    await apply([{ kind: "create-cell", id: "sram6t", name: "sram6t" }]);
    await apply(
      [
        port("VDD", 200, 0),
        port("VSS", 200, 300),
        port("bl", 0, 100),
        port("blb", 400, 100, true),
        port("wl", 0, 200),
      ],
      "sram6t",
    );
    await apply([
      {
        kind: "place-cell",
        childDocumentId: "sram6t",
        reference: "X1",
        placement: { position: { x: 400, y: 400 } },
      },
    ]);
    await apply([
      port("VDD", 400, 200),
      port("VSS", 400, 600),
      port("bl", 200, 340),
      port("wl0", 200, 460),
      port("blb", 600, 400, true),
    ]);
    const main = () =>
      controller.project.documents.find((item) => item.id === "main")!;
    const id = (name: string) =>
      main().instances.find(
        (item) =>
          item.reference === name ||
          main().netlist?.terminals.some(
            (terminal) =>
              terminal.name === name &&
              terminal.interfaceInstanceIds.includes(item.id),
          ),
      )!.id;
    for (const [pin, name] of [
      ["VDD", "VDD"],
      ["VSS", "VSS"],
      ["bl", "bl"],
      ["blb", "blb"],
      ["wl", "wl0"],
    ])
      await apply([
        {
          kind: "connect",
          from: { kind: "pin", instance: "X1", pin },
          to: {
            kind: "pin",
            instance: { kind: "instance", id: id(name!) },
            pin: "P",
          },
        },
      ]);
    return { ...harness, main, id };
  }

  it(
    "swaps a placed Cell's bl and blb in one call; its caller keeps its Nets and netlist line (#1320)",
    { timeout: 30_000 },
    async () => {
      const { controller, client, main, id } = await sramArray();
      const members = () =>
        main()
          .nets.map((net) =>
            net.terminals
              .map((terminal) => `${terminal.instanceId}.${terminal.pinName}`)
              .sort()
              .join(" "),
          )
          .sort();
      const callLine = () => {
        const exported = createDesignNetlistExport(controller.project, {
          format: "spice",
        });
        expect(exported.status, JSON.stringify(exported)).toBe("ready");
        return exported.status === "ready"
          ? exported.file.text.split("\n").find((line) => /^X1 /u.test(line))
          : undefined;
      };
      const sides = () =>
        Object.fromEntries(
          createProjectHierarchicalSymbols(controller.project)
            .find((symbol) => symbol.id === hierarchicalSymbolId("sram6t"))!
            .pins.map((pin) => [pin.name, pin.direction]),
        );
      expect(sides()).toMatchObject({ bl: "west", blb: "east" });
      expect(callLine()).toBe("X1 VDD VSS bl blb wl0 sram6t");
      const nets = members();

      const report = await client.applyActions(
        [
          {
            kind: "set-cell-symbol-pins",
            pins: [
              { name: "bl", side: "east" },
              { name: "blb", side: "west" },
            ],
          },
        ],
        { documentId: "sram6t" },
      );
      expect(report.ok, report.message).toBe(true);
      expect(sides()).toEqual({
        VDD: "north",
        VSS: "south",
        bl: "east",
        blb: "west",
        wl: "west",
      });
      expect(members()).toEqual(nets);
      expect(callLine()).toBe("X1 VDD VSS bl blb wl0 sram6t");
      // The receipt names the caller whose wiring was redrawn, and its Cell.
      expect(report.projectStructure?.changedDocumentIds).toContain("main");
      expect(report.changedObjectIds).toContain(id("X1"));
      // Its stretched wires are drawn around the block, not through it.
      expect(
        diagnoseVisualQuality(main(), controller.resolver).map(
          (finding) => finding.code,
        ),
      ).not.toContain("VISUAL_WIRE_THROUGH_SYMBOL");
    },
  );

  it(
    "refuses a Pin the Cell has not, naming the action and the Cell's Pins (#1320)",
    { timeout: 30_000 },
    async () => {
      const { controller, client } = await sramArray();
      const before = structuredClone(controller.project.documents);
      const report = await client.applyActions(
        [
          {
            kind: "set-cell-symbol-pins",
            pins: [{ name: "bll", side: "west" }],
          },
        ],
        { documentId: "sram6t" },
      );
      expect(report).toMatchObject({
        ok: false,
        actionIndex: 0,
        actionKind: "set-cell-symbol-pins",
        message:
          'actions[0] (set-cell-symbol-pins): sram6t has no Pin "bll"; its Pins: VDD, VSS, bl, blb, wl. Nothing was changed.',
      });
      expect(controller.project.documents).toEqual(before);
    },
  );

  /** The body of sram6t's block, as every caller draws it. */
  const sramBody = (project: EditorDocumentController["project"]) => {
    const body = createProjectHierarchicalSymbols(project)
      .find((symbol) => symbol.id === hierarchicalSymbolId("sram6t"))!
      .primitives.find((primitive) => primitive.kind === "polygon")!;
    const xs = body.kind === "polygon" ? body.points.map((p) => p.x) : [];
    const ys = body.kind === "polygon" ? body.points.map((p) => p.y) : [];
    return {
      width: Math.max(...xs) - Math.min(...xs),
      height: Math.max(...ys) - Math.min(...ys),
    };
  };

  it(
    "resizes a placed Cell's block; every caller draws it at that size and keeps its Nets and netlist line (#1879)",
    { timeout: 30_000 },
    async () => {
      const { controller, client, main, id } = await sramArray();
      const members = () =>
        main()
          .nets.map((net) =>
            net.terminals
              .map((terminal) => `${terminal.instanceId}.${terminal.pinName}`)
              .sort()
              .join(" "),
          )
          .sort();
      const callLine = () => {
        const exported = createDesignNetlistExport(controller.project, {
          format: "spice",
        });
        return exported.status === "ready"
          ? exported.file.text.split("\n").find((line) => /^X1 /u.test(line))
          : exported.status;
      };
      // Its first placement gave VDD and VSS room for their names.
      expect(sramBody(controller.project)).toEqual({ width: 80, height: 100 });
      const nets = members();

      const report = await client.applyActions(
        [{ kind: "set-cell-symbol-size", width: 160, height: 120 }],
        { documentId: "sram6t" },
      );
      expect(report.ok, report.message).toBe(true);
      expect(sramBody(controller.project)).toEqual({ width: 160, height: 120 });
      // Its caller's wiring follows the Pins to the new edges.
      expect(members()).toEqual(nets);
      expect(callLine()).toBe("X1 VDD VSS bl blb wl0 sram6t");
      expect(report.projectStructure?.changedDocumentIds).toContain("main");
      expect(report.changedObjectIds).toContain(id("X1"));
      expect(
        diagnoseVisualQuality(main(), controller.resolver).map(
          (finding) => finding.code,
        ),
      ).not.toContain("VISUAL_WIRE_THROUGH_SYMBOL");

      // The smallest size that fits is taken back.
      const back = await client.applyActions(
        [{ kind: "set-cell-symbol-size", width: 80, height: 100 }],
        { documentId: "sram6t" },
      );
      expect(back.ok, back.message).toBe(true);
      expect(sramBody(controller.project)).toEqual({ width: 80, height: 100 });
      expect(members()).toEqual(nets);
    },
  );

  it(
    "keeps the size an Agent gives a Cell no parent has placed yet through its first placement (#1879)",
    { timeout: 30_000 },
    async () => {
      const { controller, client } = await editor();
      const apply = async (actions: unknown[], documentId?: string) => {
        const report = await client.applyActions(
          actions,
          documentId ? { documentId } : {},
        );
        expect(report.ok, report.message).toBe(true);
      };
      await apply([{ kind: "create-cell", id: "sram6t", name: "sram6t" }]);
      await apply(
        [
          ["VDD", 200, 0],
          ["VSS", 200, 300],
          ["bl", 0, 100],
          ["blb", 400, 100],
          ["wl", 0, 200],
        ].map(([reference, x, y]) => ({
          kind: "place-component",
          symbol: "port",
          reference,
          position: { x, y },
          direction: "inout",
        })),
        "sram6t",
      );
      await apply(
        [{ kind: "set-cell-symbol-size", width: 120, height: 140 }],
        "sram6t",
      );
      expect(sramBody(controller.project)).toEqual({ width: 120, height: 140 });
      await apply([
        {
          kind: "place-cell",
          childDocumentId: "sram6t",
          reference: "X1",
          placement: { position: { x: 400, y: 400 } },
        },
      ]);
      expect(sramBody(controller.project)).toEqual({ width: 120, height: 140 });
    },
  );

  it.each([
    [
      { width: 90, height: 100 },
      "sram6t's block is centred on its origin, so a width of 90 puts its edges off the 10-unit grid: use a multiple of 20, such as 80 or 100. Nothing was changed.",
    ],
    [
      { width: 80, height: 60 },
      "sram6t's Pins and their names need a body at least 80 wide and 100 high; 80 x 60 is too small. Nothing was changed.",
    ],
  ])(
    "refuses a block size %o, naming the sizes that fit (#1879)",
    { timeout: 30_000 },
    async (size, message) => {
      const { controller, client } = await sramArray();
      const before = structuredClone(controller.project.documents);
      const report = await client.applyActions(
        [{ kind: "set-cell-symbol-size", ...size }],
        { documentId: "sram6t" },
      );
      expect(report).toMatchObject({
        ok: false,
        actionIndex: 0,
        actionKind: "set-cell-symbol-size",
        message: `actions[0] (set-cell-symbol-size): ${message}`,
      });
      expect(controller.project.documents).toEqual(before);
    },
  );

  it("draws the wires an arrange stretches clear of the parts they would cross (#1344)", async () => {
    // R2 is lined up 80 lower with R4. The stretch drops its wire from R1
    // with a crossbar halfway down, straight through R3.
    const { controller, client } = await editor();
    const apply = async (actions: unknown[]) => {
      const report = await client.applyActions(actions);
      expect(report.ok, report.message).toBe(true);
    };
    await apply(
      [
        ["R1", 0, 0],
        ["R2", 100, 0],
        ["R3", 50, 60],
        ["R4", 200, 80],
      ].map(([reference, x, y]) => ({
        kind: "place-component",
        symbol: "resistor",
        reference,
        position: { x, y },
      })),
    );
    await apply([
      { kind: "connect", from: pin("R1", "2"), to: pin("R2", "2") },
    ]);
    const netOf = (reference: string, pinName: string) => {
      const instance = controller.document.instances.find(
        (item) => item.reference === reference,
      )!;
      return controller.document.nets.find((net) =>
        net.terminals.some(
          (terminal) =>
            terminal.instanceId === instance.id && terminal.pinName === pinName,
        ),
      )?.id;
    };
    expect(netOf("R2", "2")).toBe(netOf("R1", "2"));

    await apply([
      {
        kind: "arrange",
        instances: [
          { kind: "instance", reference: "R2" },
          { kind: "instance", reference: "R4" },
        ],
        axis: "y",
        coordinate: 80,
      },
    ]);

    expect(netOf("R2", "2")).toBe(netOf("R1", "2"));
    expect(netOf("R3", "1")).toBeUndefined();
    expect(
      diagnoseVisualQuality(
        controller.document,
        new InMemorySymbolResolver(builtInSymbols),
      ).map((finding) => finding.code),
    ).not.toContain("VISUAL_WIRE_THROUGH_SYMBOL");
  });

  it("keeps a controlled source on the Nets it senses through a rewire (#1411)", async () => {
    const { controller, client, instance } = await editor();
    const apply = async (actions: unknown[]) => {
      const report = await client.applyActions(actions);
      expect(report.ok, report.message).toBe(true);
    };
    const cellPin = (name: string) => {
      const terminal = controller.document.netlist!.terminals.find(
        (item) => item.name === name,
      )!;
      return {
        net: terminal.netId,
        pin: {
          kind: "pin",
          instance: { kind: "instance", id: terminal.interfaceInstanceIds[0] },
          pin: "P",
        },
      };
    };
    await apply([
      place("port", "B", 0),
      place("capacitor", "C1", 160, { value: "1p" }),
      place("port", "E", 320),
    ]);
    await apply([
      { kind: "connect", from: cellPin("B").pin, to: pin("C1", "1") },
      { kind: "connect", from: pin("C1", "2"), to: cellPin("E").pin },
    ]);
    await apply([
      {
        kind: "place-component",
        symbol: "vccs",
        reference: "G1",
        position: { x: 500, y: 100 },
        parameters: { gm: "1m" },
        control: {
          kind: "voltage",
          positiveNetId: cellPin("B").net,
          negativeNetId: cellPin("E").net,
        },
      },
    ]);
    const before = cellPin("E").net;
    // Redraw E's wire: take it away, then draw it again.
    const wire = controller.document.routes.find(
      (route) => route.netId === before,
    )!;
    await apply([
      { kind: "delete-selection", selection: { routeIds: [wire.id] } },
    ]);
    await apply([
      { kind: "connect", from: pin("C1", "2"), to: cellPin("E").pin },
    ]);

    expect(instance("G1")!.netlist!.control).toEqual({
      kind: "voltage",
      positiveNetId: cellPin("B").net,
      negativeNetId: cellPin("E").net,
    });
    expect(
      createDesignNetlistExport(controller.project).diagnostics.map(
        (diagnostic) => diagnostic.code,
      ),
    ).not.toContain("INVALID_CONTROL_NET");
    // The rewire did retire the Net's first identity.
    expect(cellPin("E").net).not.toBe(before);
  });

  it.each(["reset-body", "clear-drawing"] as const)(
    "redraws a supply rail after %s with the supply's own label, not a second one (#1410)",
    async (mode) => {
      const { controller, client } = await editor();
      const apply = async (actions: unknown[]) => {
        const report = await client.applyActions(actions);
        expect(report.ok, report.message).toBe(true);
      };
      await apply([
        {
          kind: "add-power-rail",
          name: "VDD",
          start: { x: 0, y: -100 },
          end: { x: 100, y: -100 },
        },
      ]);
      await apply([place("resistor", "R1", 50)]);
      const terminal = controller.document.netlist!.terminals.find(
        (item) => item.name === "VDD",
      )!;
      await apply([{ kind: "reset-cell", mode }]);
      await apply([
        {
          kind: "add-power-rail",
          name: "VDD",
          start: { x: -100, y: -200 },
          end: { x: 200, y: -200 },
        },
      ]);

      const document = controller.document;
      // The Cell keeps one VDD Pin, the one its callers know.
      expect(
        document.netlist!.terminals.filter((item) => item.name === "VDD"),
      ).toEqual([expect.objectContaining({ id: terminal.id })]);
      const labels = document.annotations.filter(
        (annotation) => annotation.kind === "power-label",
      );
      expect(labels).toHaveLength(1);
      // It now stands at the new rail, on one of its ends.
      const rail = document.routes.find(
        (route) => route.presentation === "power-rail",
      )!;
      const ends = routeEndpoints(rail).flatMap((end) =>
        end.kind === "junction" ? [end.junctionId] : [],
      );
      expect(labels[0]!.anchor).toMatchObject({ kind: "object" });
      expect(ends).toContain(
        labels[0]!.anchor.kind === "object" ? labels[0]!.anchor.objectId : "",
      );
      // No Junction is left anchoring nothing.
      const anchored = new Set(
        document.annotations.flatMap((annotation) =>
          annotation.anchor.kind === "object"
            ? [annotation.anchor.objectId]
            : [],
        ),
      );
      const routed = new Set(
        document.routes.flatMap((route) =>
          routeEndpoints(route).flatMap((end) =>
            end.kind === "junction" ? [end.junctionId] : [],
          ),
        ),
      );
      expect(
        document.junctions.filter(
          (junction) => !routed.has(junction.id) && !anchored.has(junction.id),
        ),
      ).toEqual([]);
    },
  );

  it.each(["reset-body", "clear-drawing"] as const)(
    "redraws a supply as a VDD Pin marker after %s, which takes the kept Pin's place (#1410)",
    async (mode) => {
      const { controller, client } = await editor();
      const apply = async (actions: unknown[]) => {
        const report = await client.applyActions(actions);
        expect(report.ok, report.message).toBe(true);
      };
      await apply([
        {
          kind: "add-power-rail",
          name: "VDD",
          start: { x: 0, y: -100 },
          end: { x: 100, y: -100 },
        },
      ]);
      await apply([place("pmos", "M1", 50)]);
      const kept = controller.document.netlist!.terminals.find(
        (item) => item.name === "VDD",
      )!;
      const placements = structuredClone(
        controller.document.presentation.cellSymbol?.pinPlacements,
      );
      await apply([{ kind: "reset-cell", mode }]);
      await apply([
        {
          kind: "place-component",
          symbol: "vdd-port",
          reference: "VDD",
          position: { x: 300, y: -200 },
        },
      ]);

      const document = controller.document;
      const marker = document.instances.find(
        (item) => item.symbolId === "vdd-port",
      )!;
      // One VDD Pin, the marker's, on the supply's own Net.
      const pins = document.netlist!.terminals.filter(
        (item) => item.name === "VDD",
      );
      expect(pins).toEqual([
        expect.objectContaining({
          netId: kept.netId,
          interfaceInstanceIds: [marker.id],
        }),
      ]);
      // The Cell's symbol keeps the Pin where its callers see it.
      expect(document.presentation.cellSymbol?.pinPlacements).toEqual(
        placements?.map((placement) => ({
          ...placement,
          terminalId: pins[0]!.id,
        })),
      );
      // The kept label went: the marker's own is the only one.
      expect(
        document.annotations.filter(
          (annotation) => annotation.kind === "power-label",
        ),
      ).toEqual([
        expect.objectContaining({
          anchor: expect.objectContaining({ objectId: marker.id }),
        }),
      ]);
      expect(document.junctions).toEqual([]);
      // A PMOS body default on the supply stays on it.
      if (mode === "clear-drawing")
        expect(document.mosBulkDefaults?.pmosNetId).toBe(kept.netId);
    },
  );

  it("takes the kept Pin over for a VDD marker the GUI drops on the supply's own Junction (#1410)", async () => {
    const { controller, client } = await editor();
    for (const actions of [
      [
        {
          kind: "add-power-rail",
          name: "VDD",
          start: { x: 0, y: -100 },
          end: { x: 100, y: -100 },
        },
      ],
      [{ kind: "reset-cell", mode: "reset-body" }],
    ]) {
      const report = await client.applyActions(actions);
      expect(report.ok, report.message).toBe(true);
    }
    const { project, document, resolver } = controller;
    const kept = document.netlist!.terminals.find(
      (item) => item.name === "VDD",
    )!;
    const label = document.annotations.find(
      (annotation) => annotation.id === kept.interfaceAnnotationId,
    )!;
    const junctionId =
      label.anchor.kind === "object" ? label.anchor.objectId : "";
    const junction = document.junctions.find((item) => item.id === junctionId)!;
    // The marker's pin lands on the Junction, as a drop there does.
    const pin = resolver.resolve("vdd-port")!.definition.pins[0]!;
    const instance = {
      id: "VDD9",
      symbolId: "vdd-port",
      placement: {
        position: {
          x: junction.position.x - pin.at.x,
          y: junction.position.y - pin.at.y,
        },
        rotation: 0 as const,
        mirror: "none" as const,
      },
    };
    const endpoint = { kind: "junction" as const, junctionId };
    const contact = proposePlacementContact(
      document,
      resolver,
      instance,
      [
        {
          endpoint,
          connection: resolveEndpointConnection(document, resolver, endpoint)!,
          netId: kept.netId,
          preludeEdits: [],
        },
      ],
      { powerMarker: false },
    );
    expect(contact).toMatchObject({ matched: true, netId: kept.netId });
    const result = controller.dispatchProjectTransaction({
      transactionId: "drop-on-supply",
      projectId: project.id,
      expectedStructureRevision: project.structureRevision,
      actor: { kind: "human", id: "test" },
      edits: planPlacedCellPin(project, document.id, resolver, {
        instance,
        terminalId: "terminal-vdd9",
        name: "VDD",
        netId: kept.netId,
        direction: "inout",
        connectionEdits: contact.edits,
      }),
    });
    expect(result.ok, result.ok ? "" : result.error.message).toBe(true);
    expect(
      controller.document.netlist!.terminals.filter(
        (item) => item.name === "VDD",
      ),
    ).toEqual([
      expect.objectContaining({
        netId: kept.netId,
        interfaceInstanceIds: ["VDD9"],
      }),
    ]);
  });

  it("redraws two VDD markers in one call after a reset, keeping VDD first among the Pins (#1410)", async () => {
    const { controller, client } = await editor();
    const apply = async (actions: unknown[]) => {
      const report = await client.applyActions(actions);
      expect(report.ok, report.message).toBe(true);
    };
    await apply([
      {
        kind: "add-power-rail",
        name: "VDD",
        start: { x: 0, y: -100 },
        end: { x: 100, y: -100 },
      },
    ]);
    await apply([place("port", "IN", 200), place("port", "OUT", 400)]);
    const names = () =>
      controller.document.netlist!.terminals.map((item) => item.name);
    expect(names()).toEqual(["VDD", "IN", "OUT"]);
    await apply([{ kind: "reset-cell", mode: "reset-body" }]);
    // A marker per PMOS, as the Gallery's drawings have them.
    await apply(
      [300, 500].map((x) => ({
        kind: "place-component",
        symbol: "vdd-port",
        reference: "VDD",
        position: { x, y: -200 },
      })),
    );
    // The first takes the kept Pin's place in the order callers wire by;
    // the second joins it by name.
    expect(names()).toEqual(["VDD", "IN", "OUT", "VDD"]);
    const markers = controller.document.instances.filter(
      (item) => item.symbolId === "vdd-port",
    );
    expect(controller.document.netlist!.terminals[0]).toMatchObject({
      interfaceInstanceIds: [markers[0]!.id],
    });
    expect(
      controller.document.annotations.filter(
        (annotation) => annotation.kind === "power-label",
      ),
    ).toHaveLength(2);
  });

  it("keeps one supply pinPlacement per unique supply name when placing repeated vdd-port markers in a batch (#2429)", async () => {
    const { controller, client } = await editor();
    const report = await client.applyActions([
      {
        kind: "place-component",
        symbol: "vdd-port",
        id: "VDD1",
        reference: "VDD",
        position: { x: 100, y: -200 },
      },
      {
        kind: "place-component",
        symbol: "vdd-port",
        id: "VDD2",
        reference: "VDD",
        position: { x: 300, y: -200 },
      },
      {
        kind: "place-component",
        symbol: "vdd-port",
        id: "VDD3",
        reference: "VDD",
        position: { x: 500, y: -200 },
      },
      {
        kind: "place-component",
        symbol: "vdd-port",
        id: "AVDD1",
        reference: "AVDD",
        position: { x: 700, y: -200 },
      },
      {
        kind: "place-component",
        symbol: "named-ground",
        id: "VSS1",
        reference: "VSS",
        position: { x: 100, y: 200 },
      },
      {
        kind: "place-component",
        symbol: "named-ground",
        id: "VSS2",
        reference: "VSS",
        position: { x: 300, y: 200 },
      },
    ]);
    expect(report.ok, report.message).toBe(true);

    const terminalNameById = new Map(
      controller.document.netlist!.terminals.map((t) => [t.id, t.name]),
    );
    const placements =
      controller.document.presentation.cellSymbol?.pinPlacements ?? [];
    expect(
      placements.map((p) => ({
        name: terminalNameById.get(p.terminalId),
        side: p.side,
        offset: p.offset,
      })),
    ).toEqual([
      { name: "VDD", side: "north", offset: 0 },
      { name: "AVDD", side: "north", offset: 20 },
      { name: "VSS", side: "south", offset: 0 },
    ]);
  });

  it("places the palette's DMOS and depletion MOS, and a DMOS takes a SKY130 20 V model (#1425)", async () => {
    const { client, instance } = await editor();
    const placed = await client.applyActions([
      place("ndmos", "M1", 100),
      place("pdmos", "M2", 300),
      place("depletion-nmos", "M3", 500),
      place("depletion-pmos", "M4", 700),
    ]);
    expect(placed.ok, placed.message).toBe(true);
    expect(
      ["M1", "M2", "M3", "M4"].map((name) => instance(name)?.symbolId),
    ).toEqual(["ndmos", "pdmos", "depletion-nmos", "depletion-pmos"]);

    const modelled = await client.applyActions([
      {
        kind: "set-model",
        instanceId: instance("M1")!.id,
        model: "sky130_fd_pr__nfet_20v0",
      },
    ]);
    expect(modelled.ok, modelled.message).toBe(true);
    expect(instance("M1")!.netlist!.binding?.kind).toBe("external-subcircuit");
  });

  it("binds an op-amp drawing its supply pins to a Cell, keeping its wired VDD and VSS (#2337)", async () => {
    const { controller, client, instance } = await editor();
    const apply = async (actions: unknown[], documentId?: string) => {
      const report = await client.applyActions(
        actions,
        documentId ? { documentId } : {},
      );
      expect(report.ok, report.message).toBe(true);
    };
    await apply([{ kind: "create-cell", id: "l1-amp", name: "L1_amp" }]);
    await apply(
      [
        place("port", "IN+", 0),
        place("port", "IN-", 200),
        place("port", "OUT", 400),
        {
          kind: "place-component",
          symbol: "vdd-port",
          position: { x: 600, y: 0 },
        },
        {
          kind: "place-component",
          symbol: "ground",
          position: { x: 600, y: 300 },
        },
      ],
      "l1-amp",
    );
    await apply([
      { ...place("opamp", "X1", 400), variant: "supply-pins" },
      {
        kind: "place-component",
        symbol: "vdd-port",
        id: "vdd",
        position: { x: 400, y: -200 },
      },
      {
        kind: "place-component",
        symbol: "ground",
        id: "gnd",
        position: { x: 400, y: 400 },
      },
      { ...place("port", "INP", 0), id: "inp" },
      { ...place("port", "INN", 0), id: "inn", position: { x: 0, y: 300 } },
      { ...place("port", "VO", 800), id: "vo", mirror: "horizontal" },
    ]);
    const marker = (id: string, name: string) => ({
      kind: "pin",
      instance: { kind: "instance", id },
      pin: name,
    });
    await apply([
      { kind: "connect", from: pin("X1", "VDD"), to: marker("vdd", "P") },
      { kind: "connect", from: pin("X1", "VSS"), to: marker("gnd", "0") },
      { kind: "connect", from: pin("X1", "IN+"), to: marker("inp", "P") },
      { kind: "connect", from: pin("X1", "IN-"), to: marker("inn", "P") },
      { kind: "connect", from: pin("X1", "OUT"), to: marker("vo", "P") },
    ]);
    const main = () =>
      controller.project.documents.find((item) => item.id === "main")!;
    const supplyNets = () =>
      ["VDD", "VSS"].map(
        (supply) =>
          main().nets.find((net) =>
            net.terminals.some(
              (terminal) =>
                terminal.instanceId === instance("X1")!.id &&
                terminal.pinName === supply,
            ),
          )?.id,
      );
    const wired = supplyNets();
    expect(wired.every(Boolean)).toBe(true);

    await apply([
      {
        kind: "set-model",
        target: { kind: "instance", reference: "X1" },
        model: "L1_amp",
      },
    ]);
    expect(instance("X1")!.netlist!.binding).toEqual({
      kind: "subcircuit",
      childDocumentId: "l1-amp",
    });
    // The drawn supply pins stay on the Nets their wires give them.
    expect(supplyNets()).toEqual(wired);
    const exported = createDesignNetlistExport(controller.project, {
      format: "spice",
    });
    if (exported.status !== "ready")
      throw new Error(JSON.stringify(exported.diagnostics));
    // The call meets the Cell's VDD Pin, its ground on this Cell's ground
    // (VSS), then IN+, IN- and OUT.
    expect(exported.file.text).toMatch(/^X1 VDD VSS INP INN VO L1_amp$/mu);

    // The Cell's Pins still change while the op-amp's VSS, which no Pin
    // ever met, stays wired.
    const out = controller.project.documents
      .find((item) => item.id === "l1-amp")!
      .netlist!.terminals.find((terminal) => terminal.name === "OUT")!;
    await apply(
      [{ kind: "rename-cell-terminal", terminalId: out.id, name: "out" }],
      "l1-amp",
    );
    expect(supplyNets()).toEqual(wired);
  });

  it("shows a device's multiplier as ×m beside it, bound to m (#1423)", async () => {
    const { controller, client, instance } = await editor();
    const placed = await client.applyActions([
      place("npn", "Q2", 100, { m: "8" }),
      place("nmos", "M1", 400, { m: "4" }),
    ]);
    expect(placed.ok, placed.message).toBe(true);
    const shown = await client.applyActions([
      {
        kind: "set-instance-display",
        instanceIds: [instance("Q2")!.id, instance("M1")!.id],
        showParameters: { m: true },
      },
    ]);
    expect(shown.ok, shown.message).toBe(true);
    const multipliers = controller.document.annotations.filter(
      (annotation) =>
        annotation.binding?.kind === "instance-value" &&
        annotation.binding.parameter === "m",
    );
    expect(multipliers).toHaveLength(2);
    const svg = renderDocumentSvg(controller.document, controller.resolver);
    expect(svg).toContain("×8");
    expect(svg).toContain("×4");

    // A part with no multiplier refuses the display.
    await client.applyActions([place("resistor", "R1", 700, { value: "1k" })]);
    const refused = await client.applyActions([
      {
        kind: "set-instance-display",
        instanceIds: [instance("R1")!.id],
        showParameters: { m: true },
      },
    ]);
    expect(refused.ok).toBe(false);
  });

  it("moves a label to a part's other side with the end it reads from (#1414)", async () => {
    const { controller, client, instance } = await editor();
    await client.applyActions([
      { ...place("resistor", "R1", 100, { value: "1k" }), showValue: true },
    ]);
    const value = controller.document.annotations.find(
      (annotation) =>
        annotation.binding?.kind === "instance-value" &&
        annotation.binding.instanceId === instance("R1")!.id,
    )!;
    const moved = await client.applyActions([
      {
        kind: "move-annotation",
        annotationId: value.id,
        position: { x: 80, y: 100 },
        alignment: "end",
      },
    ]);
    expect(moved.ok, moved.message).toBe(true);
    expect(
      controller.document.annotations.find((item) => item.id === value.id),
    ).toMatchObject({ alignment: "end" });
  });

  it("says which labels arrange-labels leaves in place, and re-places moved ones on request (#1414)", async () => {
    const { controller, client, instance } = await editor();
    await client.applyActions([
      { ...place("resistor", "R1", 100, { value: "1k" }), showValue: true },
    ]);
    const id = instance("R1")!.id;
    const value = () =>
      controller.document.annotations.find(
        (annotation) =>
          annotation.binding?.kind === "instance-value" &&
          annotation.binding.instanceId === id,
      )!;
    const drawn = structuredClone(value().anchor);
    await client.applyActions([
      {
        kind: "move-annotation",
        annotationId: value().id,
        position: { x: 400, y: 300 },
      },
    ]);

    const kept = await client.applyActions([
      { kind: "arrange-labels", instanceIds: [id] },
    ]);
    expect(kept.ok, kept.message).toBe(true);
    expect(kept.diagnosticDelta?.added).toContainEqual(
      expect.objectContaining({
        code: "LABELS_LEFT_IN_PLACE",
        severity: "info",
        objectIds: [value().id],
        message: expect.stringContaining("moved by hand"),
      }),
    );

    const replaced = await client.applyActions([
      { kind: "arrange-labels", instanceIds: [id], includeManual: true },
    ]);
    expect(replaced.ok, replaced.message).toBe(true);
    expect(value().anchor).toEqual(drawn);
  });

  it("hides colliding parallel values only on hideCrowdedValues and reports LABELS_VALUES_HIDDEN (#2619)", async () => {
    const { controller, client, instance } = await editor();
    await client.applyActions([
      {
        ...place("resistor", "R0", 250, { value: "400Ω" }),
        showValue: true,
      },
      {
        ...place("resistor", "R1", 320, { value: "400Ω" }),
        showValue: true,
      },
    ]);
    const r0 = instance("R0")!.id;
    const r1 = instance("R1")!.id;
    // Move R0/R1 labels inward so their 400Ω values collide between them,
    // and box in their outer sides (y=80..120) so 400Ω cannot fit cleanly there.
    const r0Ref = controller.document.annotations.find(
      (a) =>
        a.binding?.kind === "instance-reference" && a.binding.instanceId === r0,
    )!;
    const r0Val = controller.document.annotations.find(
      (a) =>
        a.binding?.kind === "instance-value" && a.binding.instanceId === r0,
    )!;
    const r1Ref = controller.document.annotations.find(
      (a) =>
        a.binding?.kind === "instance-reference" && a.binding.instanceId === r1,
    )!;
    const r1Val = controller.document.annotations.find(
      (a) =>
        a.binding?.kind === "instance-value" && a.binding.instanceId === r1,
    )!;
    // Put two horizontal wires boxing in the outer sides (y=80..120) via real
    // Agent placement + routing, and place R0/R1's labels facing inward so 400Ω collides.
    const setup = await client.applyActions([
      {
        kind: "place-component",
        id: "PL",
        symbol: "port",
        reference: "PL",
        position: { x: 180, y: 120 },
      },
      {
        kind: "place-component",
        id: "PR",
        symbol: "port",
        reference: "PR",
        position: { x: 390, y: 120 },
      },
      {
        kind: "place-component",
        id: "TL",
        symbol: "port",
        reference: "TL",
        position: { x: 180, y: 80 },
      },
      {
        kind: "place-component",
        id: "TR",
        symbol: "port",
        reference: "TR",
        position: { x: 390, y: 80 },
      },
      {
        kind: "route-net",
        target: {
          kind: "pins",
          pins: [
            { instanceId: r0, pinName: "2" },
            { instanceId: "PL", pinName: "P" },
          ],
        },
      },
      {
        kind: "route-net",
        target: {
          kind: "pins",
          pins: [
            { instanceId: r1, pinName: "2" },
            { instanceId: "PR", pinName: "P" },
          ],
        },
      },
      {
        kind: "route-net",
        target: {
          kind: "pins",
          pins: [
            { instanceId: r0, pinName: "1" },
            { instanceId: "TL", pinName: "P" },
            { instanceId: r1, pinName: "1" },
            { instanceId: "TR", pinName: "P" },
          ],
        },
      },
      {
        kind: "move-annotation",
        annotationId: r0Ref.id,
        position: { x: 259, y: 105 },
        alignment: "start",
      },
      {
        kind: "move-annotation",
        annotationId: r0Val.id,
        position: { x: 259, y: 125 },
        alignment: "start",
      },
      {
        kind: "move-annotation",
        annotationId: r1Ref.id,
        position: { x: 311, y: 105 },
        alignment: "end",
      },
      {
        kind: "move-annotation",
        annotationId: r1Val.id,
        position: { x: 311, y: 125 },
        alignment: "end",
      },
    ]);
    expect(setup.ok, setup.message).toBe(true);
    const hidden = await client.applyActions([
      {
        kind: "arrange-labels",
        instanceIds: [r0, r1],
        includeManual: true,
        hideCrowdedValues: true,
      },
    ]);
    expect(hidden.ok, hidden.message).toBe(true);
    expect(hidden.diagnosticDelta?.added).toContainEqual(
      expect.objectContaining({
        code: "LABELS_VALUES_HIDDEN",
        severity: "info",
        objectIds: expect.arrayContaining([r0Val.id, r1Val.id]),
      }),
    );
    expect(instance("R0")?.netlist?.parameters.value).toBe("400Ω");
    expect(instance("R1")?.netlist?.parameters.value).toBe("400Ω");
  });

  it("draws a rail of a supply whose VDD Pin marker stands, leaving the marker's label (#1410)", async () => {
    const { controller, client } = await editor();
    const marked = await client.applyActions([
      {
        kind: "place-component",
        symbol: "vdd-port",
        reference: "VDD",
        position: { x: 100, y: -100 },
      },
    ]);
    expect(marked.ok, marked.message).toBe(true);
    const labels = () =>
      controller.document.annotations
        .filter((annotation) => annotation.kind === "power-label")
        .map((annotation) => structuredClone(annotation));
    const before = labels();

    const railed = await client.applyActions([
      {
        kind: "add-power-rail",
        name: "VDD",
        start: { x: 200, y: -200 },
        end: { x: 300, y: -200 },
      },
    ]);
    expect(railed.ok, railed.message).toBe(true);
    // The marker keeps its own label; the rail draws one of its own.
    for (const label of before) expect(labels()).toContainEqual(label);
    expect(labels()).toHaveLength(before.length + 1);
  });

  it("shows a MOS's ×m once: in its W/L while that shows, else under its name (#1423)", async () => {
    const { controller, client, instance } = await editor();
    await client.applyActions([
      {
        ...place("nmos", "M1", 100, { w: "10u", l: "1u", m: "4" }),
        showValue: true,
      },
      place("npn", "Q1", 400, { m: "8" }),
    ]);
    const m1 = instance("M1")!.id;
    const q1 = instance("Q1")!.id;
    const shown = await client.applyActions([
      {
        kind: "set-instance-display",
        instanceIds: [m1, q1],
        showParameters: { m: true },
      },
    ]);
    expect(shown.ok, shown.message).toBe(true);
    const counts = () =>
      renderDocumentSvg(controller.document, controller.resolver).split("×4")
        .length - 1;
    // The W/L reads 10u/1u ×4 already: the count is not drawn again.
    expect(counts()).toBe(1);

    const hidden = await client.applyActions([
      { kind: "set-instance-display", instanceIds: [m1], showValue: false },
    ]);
    expect(hidden.ok, hidden.message).toBe(true);
    // With the W/L hidden, its own label says ×4, a text row under the
    // name as a BJT's ×8 is, not in the taller row the W/L took.
    expect(counts()).toBe(1);
    // A part's name, or its ×m label, by its offset down from the part.
    const row = (instanceId: string, parameter?: "m") => {
      const label = controller.document.annotations.find((annotation) =>
        parameter
          ? annotation.binding?.kind === "instance-value" &&
            annotation.binding.instanceId === instanceId &&
            annotation.binding.parameter === parameter
          : annotation.binding?.kind === "instance-reference" &&
            annotation.binding.instanceId === instanceId,
      );
      return label?.anchor.kind === "object"
        ? label.anchor.localOffset.y
        : Number.NaN;
    };
    expect(row(m1, "m") - row(m1)).toBe(row(q1, "m") - row(q1));
  });

  it("leaves the Document alone for a list that changes nothing", async () => {
    const { controller, client, instance } = await editor();
    expect((await client.applyActions([place("resistor", "R1", 100)])).ok).toBe(
      true,
    );
    const before = structuredClone(controller.document);
    const report = await client.applyActions([
      {
        kind: "move",
        target: { kind: "instance", reference: "R1" },
        position: instance("R1")!.placement!.position,
      },
    ]);
    expect(report).toMatchObject({
      ok: true,
      applied: false,
      revision: before.revision,
      changedObjectIds: [],
      editKinds: [],
    });
    expect(controller.document).toEqual(before);
  });

  it("names what a refused edit would lose or join (#3180)", async () => {
    const { client } = await editor();
    const target = { kind: "instance", reference: "R1" };
    const built = await client.applyActions([
      place("resistor", "R1", 100),
      place("resistor", "R2", 200),
      place("vdd-port", "VDD", 300),
      { ...place("ground", "G", 400), id: "gnd", reference: undefined },
      { kind: "connect", from: pin("R1", "1"), to: pin("R2", "1") },
      { kind: "add-label", target: pin("R1", "1"), text: "VX" },
    ]);
    expect(built.ok, built.message).toBe(true);
    const collapsed = await client.applyActions([
      {
        kind: "move",
        target,
        pinAnchor: { pinName: "1", position: { x: 200, y: 80 } },
      },
    ]);
    expect(collapsed.ok).toBe(false);
    expect(collapsed.message).toContain('the label "VX"');
    const shorted = await client.applyActions([
      { kind: "connect", from: pin("VDD", "P"), to: pin("gnd", "0") },
    ]);
    expect(shorted.message).toMatch(
      /incompatible power domains: (?:VDD and 0|0 and VDD)$/u,
    );
  });
});
