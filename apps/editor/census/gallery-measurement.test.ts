import { createEmptyProject, type CircuitProject } from "@icm/model";
import { serializeProject } from "@icm/project-protocol";
import { expect, it } from "vitest";

import { measureGalleryDrawing, type CheckGroup } from "./gallery-measurement";

function circuit(value: string) {
  const project = createEmptyProject("drawing", "Synthetic Gallery circuit");
  const sheet = project.documents[0]!;
  sheet.instances.push({
    id: "R1",
    reference: "R1",
    symbolId: "resistor",
    placement: { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
    netlist: {
      binding: { kind: "primitive", deviceClass: "resistor" },
      parameters: { value },
    },
  });
  sheet.nets.push(
    { id: "top", terminals: [{ instanceId: "R1", pinName: "1" }] },
    { id: "bottom", terminals: [{ instanceId: "R1", pinName: "2" }] },
  );
  return project;
}

function measure(project: CircuitProject | string, ...checks: CheckGroup[]) {
  return measureGalleryDrawing(
    {
      id: "synthetic",
      name: "Synthetic Gallery circuit",
      project_text:
        typeof project === "string" ? project : serializeProject(project),
    },
    new Set(checks),
  );
}

it("records a malformed Project as a load, open and insert failure", async () => {
  const result = await measure("{ malformed", "load", "netlist", "insert");
  expect(result.checks).toEqual({
    load: expect.any(String),
    open: expect.any(String),
    insert: expect.any(String),
  });
  for (const value of Object.values(result.checks))
    expect(value).not.toBe("ok");
  expect(result.insertOutcome).toBe("failed");
});

it("loads a drawing that the real placement commit rejects", async () => {
  const drawing = circuit("1k");
  drawing.documents[0]!.presentation.styleProfileId = "other-style-profile";
  const result = await measure(drawing, "load", "insert");
  expect(result.checks).toEqual({
    load: "ok",
    open: "ok",
    insert: expect.stringContaining("different style profiles"),
  });
  expect(result.insertOutcome).toBe("failed");
});

it("records an electrical edit as a change to the exported SPICE digest", async () => {
  const base = await measure(circuit("1k"), "netlist");
  const edited = await measure(circuit("2k"), "netlist");
  for (const result of [base, edited]) {
    expect(result.checks).toEqual({
      load: "ok",
      netlist: "ok",
      netlistMark: "ok",
    });
    expect(result.netlistMark).toBe(false);
    expect(result.netlistHash).toMatch(/^[a-f0-9]{64}$/u);
  }
  expect(edited.netlistHash).not.toBe(base.netlistHash);
});
