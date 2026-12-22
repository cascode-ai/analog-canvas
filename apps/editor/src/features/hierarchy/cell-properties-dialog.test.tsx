// @vitest-environment jsdom
import {
  executeProjectTransaction,
  planSetCellSymbolPresentation,
  planSwapCellPorts,
} from "@icm/edit-engine";
import {
  createEmptyProject,
  projectCellInterface,
  type CircuitProject,
} from "@icm/model";
import { createDesignNetlistExport } from "@icm/netlist";
import { importSpiceSources } from "@icm/spice";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { hierarchyNavigationFixture } from "../../../../../fixtures/netlists/hierarchy-navigation/fixture";
import {
  CellPropertiesDialog,
  type CellPropertiesDialogProps,
} from "./cell-properties-dialog";

const props = (
  project: CircuitProject,
  cellId: string,
): CellPropertiesDialogProps => ({
  project,
  cellId,
  onClose: vi.fn(),
  onSetTop: vi.fn(),
  onRename: vi.fn(),
  onRenamePin: vi.fn(),
  onSetPinDirection: vi.fn(),
  onMovePin: vi.fn(),
  onDeclarePin: vi.fn(() => ({ ok: true, message: "Declared Cell Pin" })),
  onEditParameter: vi.fn(() => ({ ok: true, message: "" })),
  onSymbolSizeChange: vi.fn(),
  onPinPlacementChange: vi.fn(),
});

const render = (project: CircuitProject, cellId: string) =>
  renderToStaticMarkup(<CellPropertiesDialog {...props(project, cellId)} />);

describe("CellPropertiesDialog", () => {
  it("edits one shared definition on one sheet and leaves Cell actions to the tree", () => {
    const markup = render(hierarchyNavigationFixture(), "channel");
    expect(markup).toContain('aria-label="Cell name"');
    expect(markup).toContain("Shared by 2 uses");
    expect(markup).toContain('aria-label="Cell symbol"');
    // Each Pin is one row: name, direction and symbol side together.
    expect(markup.match(/aria-label="Port IN name"/gu)).toHaveLength(1);
    expect(markup).toContain('aria-label="Formal port IN direction"');
    expect(markup).toContain('aria-label="Cell symbol IN pin side"');
    expect(markup).toContain('aria-label="Parameter gain default"');
    // Top is a state of the definition, so the sheet can switch it.
    expect(markup).toContain(">Set as Top</button>");
    for (const moved of [
      "Move earlier",
      "New definition",
      "Import Cell",
      "Jump to caller",
      ">Place<",
      ">Open<",
      ">Delete<",
    ])
      expect(markup).not.toContain(moved);
  });

  it("edits a pin's offset beside its side, and none while the side is Auto", async () => {
    let project = hierarchyNavigationFixture();
    const port = projectCellInterface(
      project.documents.find((item) => item.id === "channel")!.netlist!,
    ).ports.find((item) => item.name === "IN")!;
    const onPinPlacementChange = vi.fn();
    // jsdom lays nothing out and loads no fonts; the symbol preview only
    // measures.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        ready: Promise.resolve(),
        addEventListener() {},
        removeEventListener() {},
      },
    });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const show = () =>
      act(async () =>
        root.render(
          <CellPropertiesDialog
            {...props(project, "channel")}
            onPinPlacementChange={onPinPlacementChange}
          />,
        ),
      );
    const field = () =>
      host.querySelector<HTMLInputElement>(
        '[aria-label="Cell symbol IN pin offset"]',
      )!;
    await show();
    // An automatic side places the pin itself.
    expect(field().disabled).toBe(true);
    expect(field().placeholder).toBe("Auto");
    expect(field().value).toBe("");

    const placed = executeProjectTransaction(project, {
      transactionId: "place-in-north",
      projectId: project.id,
      expectedStructureRevision: project.structureRevision,
      actor: { kind: "human", id: "test" },
      edits: planSetCellSymbolPresentation(project, "channel", {
        pinPlacements: [{ terminalId: port.id, side: "north", offset: 20 }],
      }),
    });
    expect(placed.ok).toBe(true);
    project = placed.project;
    await show();
    expect(field().disabled).toBe(false);
    expect(field().value).toBe("20");

    // Leaving the field commits the typed offset with the pin's side.
    await act(async () => field().focus());
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(field(), "40");
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => field().blur());
    expect(onPinPlacementChange).toHaveBeenCalledOnce();
    expect(onPinPlacementChange).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "cell", ownerId: "channel" }),
      port.id,
      "north",
      40,
    );
    await act(async () => root.unmount());
    host.remove();
    Reflect.deleteProperty(document, "fonts");
    vi.unstubAllGlobals();
  });

  it("lists the projected Ports that the generated symbol consumes", () => {
    const project = createEmptyProject("project", "Project");
    const cell = project.documents[0]!;
    cell.netlist!.terminals.push(
      {
        id: "terminal-out-a",
        name: "Vout",
        netId: "net-out",
        direction: "output",
        interfaceInstanceIds: ["P1"],
      },
      {
        id: "terminal-out-b",
        name: "vOUT",
        netId: "net-out",
        direction: "output",
        interfaceInstanceIds: ["P2"],
      },
      {
        id: "terminal-in",
        name: "Vin",
        netId: "net-in",
        direction: "input",
        interfaceInstanceIds: ["P3"],
      },
    );
    const markup = render(project, cell.id);
    expect(
      markup.match(/aria-label="Formal port [^"]+ direction"/gu),
    ).toHaveLength(2);
    expect(markup).toContain('aria-label="Formal port Vout direction"');
    expect(markup).toContain("2 markers");
    expect(markup).toContain("Default entry");
    expect(markup).not.toContain("Set as Top");
  });

  it("shows one Port of mixed directions as Mixed, with no conflict", () => {
    const project = createEmptyProject("project", "Project");
    const cell = project.documents[0]!;
    cell.netlist!.terminals.push(
      {
        id: "terminal-a",
        name: "IO",
        netId: "net-io",
        direction: "input",
        interfaceInstanceIds: ["P1"],
      },
      {
        id: "terminal-b",
        name: "io",
        netId: "net-io",
        direction: "output",
        interfaceInstanceIds: ["P2"],
      },
    );
    const markup = render(project, cell.id);
    expect(
      markup.match(/aria-label="Formal port [^"]+ direction"/gu),
    ).toHaveLength(1);
    expect(markup).not.toContain("Direction conflict");
    expect(markup).toContain(
      '<option value="" disabled="" selected="">Mixed</option>',
    );
  });

  it("lists the Pins in netlist order, with the pins the netlist adds (#2177)", async () => {
    const imported = await importSpiceSources(
      [
        {
          path: "cells.spi",
          bytes: new TextEncoder().encode(
            [
              ".subckt rc_stage IN OUT VSS",
              "R1 IN OUT 1k",
              "C1 OUT VSS 1n",
              ".ends rc_stage",
              ".subckt amp IN OUT",
              "R1 IN OUT 1k",
              "C1 OUT 0 1p",
              ".ends amp",
              "X1 a b 0 rc_stage",
              "X2 b c amp",
              ".end",
            ].join("\n"),
          ),
        },
      ],
      "cells.spi",
    );
    let project = imported.project!;
    const cellId = (name: string) =>
      project.documents.find((item) => item.name === name)!.id;
    // Each row as "order name moves": u/d a live up/down button, x a
    // disabled one, - none.
    const rows = (name: string) =>
      render(project, cellId(name))
        .split(/<div class="cell-props-row cell-pin-row[^"]*" role="row">/u)
        .slice(2)
        .map((row) => {
          const order = /class="cell-pin-order">(\d+)</u.exec(row)?.[1];
          const added = /class="cell-pin-added-name">(\w+)</u.exec(row)?.[1];
          if (added) return `${order} ${added} added`;
          const pin = /aria-label="Port (\w+) name"/u.exec(row)?.[1];
          const move = (way: "up" | "down") => {
            const button = new RegExp(
              `<button[^>]*aria-label="Move ${pin} ${way}"[^>]*>`,
              "u",
            ).exec(row)?.[0];
            if (button === undefined) return "-";
            return button.includes("disabled") ? "x" : way[0];
          };
          return `${order} ${pin} ${move("up")}${move("down")}`;
        });
    const netlist = () => {
      const result = createDesignNetlistExport(project);
      return result.status === "ready" ? result.file.text : result.status;
    };
    // A Cell read from a file keeps the order the file declares its Pins
    // in, VSS among them: each moves, and the netlist writes it as it reads.
    expect(rows("rc_stage")).toEqual(["1 IN xd", "2 OUT ud", "3 VSS ux"]);
    expect(netlist()).toContain(".subckt rc_stage IN OUT VSS\n");
    expect(render(project, cellId("rc_stage"))).not.toContain("supplies lead");
    // Ground's pin, which the netlist adds, shows where it is written.
    expect(rows("amp")).toEqual(["1 VSS added", "2 IN xd", "3 OUT ux"]);

    // Moving OUT up swaps it with IN: the definition and its call change
    // alike, and the table still matches.
    const swap = (from: CircuitProject, id: string) =>
      executeProjectTransaction(from, {
        transactionId: id,
        projectId: from.id,
        expectedStructureRevision: from.structureRevision,
        actor: { kind: "human", id: "test" },
        edits: planSwapCellPorts(
          from,
          cellId("rc_stage"),
          from.documents
            .find((item) => item.name === "rc_stage")!
            .netlist!.terminals.find((terminal) => terminal.name === "OUT")!.id,
          from.documents
            .find((item) => item.name === "rc_stage")!
            .netlist!.terminals.find((terminal) => terminal.name === "IN")!.id,
        ),
      });
    const moved = swap(project, "move-out-up");
    expect(moved.ok).toBe(true);
    project = moved.project;
    expect(rows("rc_stage")).toEqual(["1 OUT xd", "2 IN ud", "3 VSS ux"]);
    expect(netlist()).toContain(".subckt rc_stage OUT IN VSS\n");
    expect(netlist()).toMatch(/^X1 b a VSS rc_stage$/mu);

    // A legacy drawn Cell initially shows supplies first. Move the supply
    // itself from that displayed position, even when it was declared last.
    const drawn = project.documents.find((item) => item.name === "rc_stage")!;
    delete drawn.importReference;
    delete drawn.netlist!.pinOrder;
    expect(rows("rc_stage")).toEqual(["1 VSS xd", "2 OUT ud", "3 IN ux"]);
    expect(netlist()).toContain(".subckt rc_stage VSS OUT IN\n");
    expect(netlist()).toMatch(/^X1 VSS b a rc_stage$/mu);
    const placed = executeProjectTransaction(project, {
      transactionId: "move-supply-down",
      projectId: project.id,
      expectedStructureRevision: project.structureRevision,
      actor: { kind: "human", id: "test" },
      edits: planSwapCellPorts(
        project,
        drawn.id,
        drawn.netlist!.terminals.find((pin) => pin.name === "VSS")!.id,
        drawn.netlist!.terminals.find((pin) => pin.name === "OUT")!.id,
      ),
    });
    expect(placed.ok).toBe(true);
    project = placed.project;
    expect(netlist()).toContain(".subckt rc_stage OUT VSS IN\n");
    expect(netlist()).toMatch(/^X1 b VSS a rc_stage$/mu);
  });

  it("keeps imported parameters without defaults and offers adding one", () => {
    const project = createEmptyProject("project", "Project");
    const cell = project.documents[0]!;
    cell.netlist!.formalParameters = [{ name: "Imported" }];
    const markup = render(project, cell.id);
    expect(markup).toContain('aria-label="Parameter Imported name"');
    expect(markup).toContain('placeholder="No default"');
    // Unused, it can be removed; only its × icon explains itself on hover.
    const remove =
      /<button[^>]*aria-label="Remove parameter Imported"[^>]*>/u.exec(
        markup,
      )?.[0];
    expect(remove).toContain('title="Remove this unused parameter"');
    expect(remove).not.toContain("disabled");
    expect(markup).not.toContain("internal uses");
    expect(markup).toContain('aria-label="Add parameter"');
  });
});
