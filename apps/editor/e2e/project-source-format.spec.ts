import { expect, test } from "@playwright/test";
import { createEmptyProject } from "@icm/model";
import {
  serializeProject,
  CURRENT_PROJECT_FILE_VERSION,
} from "@icm/project-protocol";
import { withProjectComponentDefinitions } from "@icm/symbols";
import { openProject, downloadBytes } from "./editor-fixtures.js";

test("exports complete portable instance data from the editor", async ({
  page,
}) => {
  const project = withProjectComponentDefinitions(
    createEmptyProject("portable-browser", "Portable browser"),
  );
  const document = project.documents[0]!;
  document.instances.push({
    id: "R1",
    symbolId: "resistor",
    reference: "R1",
    placement: { position: { x: 200, y: 200 }, rotation: 0, mirror: "none" },
    netlist: { parameters: { value: "1k" } },
  });
  document.annotations.push({
    id: "name-R1",
    kind: "instance-label",
    binding: { kind: "instance-reference", instanceId: "R1" },
    anchor: {
      kind: "object",
      objectId: "R1",
      localOffset: { x: 25, y: 0 },
      fallbackPosition: { x: 225, y: 200 },
    },
    alignment: "middle",
    rotation: 0,
    locked: false,
  });
  await openProject(page, serializeProject(project), "portable.icproj.json");
  const source = JSON.parse(
    (await downloadBytes(page, "File", "Export Project File…")).toString(),
  );
  expect(source.schemaVersion).toBe(CURRENT_PROJECT_FILE_VERSION);
  const device = source.documents[0].instances[0];
  expect(device).toMatchObject({
    type: "resistor",
    name: "R1",
    coordinate: [200, 200],
    parameters: { value: "1k" },
    labels: [{ bind: "name" }],
  });
  expect(source.documents[0].annotations).toEqual([]);
});
