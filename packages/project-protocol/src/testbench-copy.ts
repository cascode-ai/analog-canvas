import { sha256Hex } from "@icm/derived";
import type { CircuitProject, ProjectSimulationFolder } from "@icm/model";
import { newFolderCellRole } from "@icm/netlist";
import { z } from "zod";

// An editable note travels with exactly one folder, including through older
// Project readers. It grants no rights, authorship or evidence.
const path = "canvas-test-origin.json";
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const credit = z.strictObject({
  entryId: z.string(),
  revisionId: z.string().optional(),
  author: z.string().optional(),
});
const origin = z.strictObject({
  format: z.literal("canvas-test-origin-v1"),
  folderId: z.string(),
  source: credit
    .extend({
      original: credit.optional(),
      known: z.boolean(),
      input: digest,
      drawing: digest,
    })
    .nullable(),
});
function read(folder: ProjectSimulationFolder) {
  const text = folder.input.files.find((file) => file.path === path)?.text;
  if (folder.input.entry === path || folder.input.configPath === path) return;
  if (!text || text.length > 4096) return;
  try {
    return origin.parse(JSON.parse(text));
  } catch {
    return;
  }
}
function hash(value: unknown) {
  return sha256Hex(
    JSON.stringify(value, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    ),
  );
}
function inputs(folder: ProjectSimulationFolder) {
  return hash({
    ...folder.input,
    files: folder.input.files.filter((file) => file.path !== path),
  });
}
function drawing(project: CircuitProject, folder: ProjectSimulationFolder) {
  let known = true;
  const sheets = folder.input.circuitBindings.map((binding) => {
    const sheet = project.documents.find((d) => d.id === binding.documentId);
    if (!sheet) {
      known = false;
      return null;
    }
    if (binding.emission === "subcircuit") known = false;
    // Only a distinct DUT instance separates drawn conditions from DUT sizing.
    const children = sheet.instances.filter(
      (i) => i.netlist?.binding?.kind === "subcircuit",
    );
    if (
      newFolderCellRole(project, sheet.id) !== "testbench" ||
      children.length !== 1 ||
      sheet.instances.some(
        (i) =>
          i.symbolId !== "ground" &&
          i.netlist?.binding?.kind !== "subcircuit" &&
          !(
            i.netlist?.binding?.kind === "primitive" &&
            [
              "voltage-source",
              "current-source",
              "capacitor",
              "resistor",
            ].includes(i.netlist.binding.deviceClass)
          ),
      )
    )
      known = false;
    return [
      sheet.netlist,
      sheet.instances.map((i) => [i.id, i.symbolId, i.netlist]),
      sheet.nets
        .map((n) => [
          n.id,
          n.terminals.map((t) => [t.instanceId, t.pinName]).sort(),
        ])
        .sort(),
    ];
  });
  return { known, hash: hash(sheets) };
}
function record(
  folder: ProjectSimulationFolder,
  source: z.infer<typeof origin>["source"],
) {
  const input = folder.input;
  const previous = read(folder);
  if (
    !previous &&
    (input.files.length >= 4096 ||
      input.files.some((f) => f.path === path) ||
      input.circuitBindings.some((b) => b.path === path) ||
      input.dependencies.some((d) => d.mountPath === path) ||
      input.entry === path ||
      input.configPath === path)
  )
    return;
  const text = JSON.stringify(
    { format: "canvas-test-origin-v1", folderId: folder.id, source },
    null,
    2,
  );
  input.files = [...input.files.filter((f) => f.path !== path), { path, text }];
}
interface SharedTestEntry {
  publicSimulation?: boolean | undefined;
  revisionId?: string | undefined;
  rights?:
    | {
        testbenches?: { revision: string; author: string } | undefined;
        scope?: string[] | undefined;
        author?: string | undefined;
        revision?: string | undefined;
      }
    | undefined;
}
export function branchPublicProject(
  project: CircuitProject,
  id: string,
  entryId: string,
  entry?: SharedTestEntry,
) {
  const rights = entry?.rights;
  const grant =
    rights?.testbenches ??
    (rights?.scope?.includes("testbenches") ? rights : undefined);
  const copy = copySharedTests(
    entry?.publicSimulation === true
      ? project
      : { ...project, simulationFolders: [] },
    entryId,
    grant?.revision ?? entry?.revisionId ?? rights?.revision,
    grant?.author,
  );
  copy.id = id;
  copy.structureRevision = 0;
  return copy;
}
export function copySharedTests(
  project: CircuitProject,
  entryId: string,
  revisionId?: string,
  author?: string,
) {
  const copy = structuredClone(project);
  for (const folder of copy.simulationFolders) {
    const baseline = drawing(copy, folder);
    const prior = read(folder)?.source;
    record(folder, {
      original:
        prior?.original ??
        (prior
          ? {
              entryId: prior.entryId,
              revisionId: prior.revisionId,
              author: prior.author,
            }
          : undefined),
      entryId,
      revisionId,
      input: inputs(folder),
      author,
      known: baseline.known,
      drawing: baseline.hash,
    });
  }
  return copy;
}
export function newLocalTest(folder: ProjectSimulationFolder) {
  const created = structuredClone(folder);
  if (!read(created)) record(created, null);
  return created;
}
export function testRelationship(
  project: CircuitProject,
  folder: ProjectSimulationFolder,
) {
  const note = read(folder);
  if (!note) return "Unconfirmed";
  if (!note.source || note.folderId !== folder.id) return "New";
  if (inputs(folder) !== note.source.input) return "Modified";
  const current = drawing(project, folder);
  if (current.hash === note.source.drawing) return "Inherited";
  return current.known && note.source.known ? "Modified" : "Unconfirmed";
}
export function testCredit(folder: ProjectSimulationFolder) {
  const source = read(folder)?.source;
  if (!source) return "";
  const describe = (item: z.infer<typeof credit>) =>
    [item.author, item.entryId, item.revisionId ?? "unknown revision"]
      .filter(Boolean)
      .join(" / ");
  return (
    "Test source (unconfirmed): " +
    describe(source) +
    (source.original ? " - Original: " + describe(source.original) : "")
  );
}
