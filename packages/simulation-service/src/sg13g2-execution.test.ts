import { expect, it } from "vitest";
import { prepareFolderExecutionInput } from "./prepare-input.js";
import { CapabilitiesSchema } from "./contract.js";
import { sg13g2Project } from "../test-support/sg13g2-project.js";
import { newFolderProfile } from "@icm/netlist";
import profile from "../../../containers/ngspice/sg13g2/profile.json";
import sky130 from "../../../containers/ngspice/hosted-sky130-profile.json";

const profiles = [sky130, profile].map((p) => ({
  id: p.id,
  engine: "ngspice" as const,
  corners: p.qualifiedScope.sections,
  devices: p.qualifiedScope.devices,
  dependencies: [{ id: p.models.id, sha256: p.models.contentSha256 }],
  cellLibraries:
    p.id === profile.id
      ? profile.cellLibraries.map((l) => ({
          id: l.id,
          sha256: l.contentSha256,
          cells: l.cells,
          directive: "include" as const,
          masters: l.masters,
        }))
      : [],
}));
const caps = CapabilitiesSchema.parse({
  configured: true,
  inputs: ["raw", "structured"],
  rawfileCollection: "declared-single-ascii",
  analyses: ["op", "dc", "ac", "tran", "noise"],
  parsedAnalyses: ["op", "dc", "ac", "tran", "noise"],
  profiles: [profiles[1]],
  modelLibrary: {
    path: profile.models.library.runtimePath,
    section: "nominal",
  },
  maxInputBytes: 2097152,
  maxOutputBytes: 67108864,
  maxTimeoutMs: 120000,
  cancel: true,
});

it("selects the only SG13 Profile and prepares all dependencies without changing the Project", async () => {
  const { project, folder } = sg13g2Project();
  const before = structuredClone(project);
  expect(
    newFolderProfile(profiles, { project, documentId: project.topDocumentId }),
  ).toEqual({ ok: true, profileId: profile.id });
  const prepared = await prepareFolderExecutionInput(project, folder, caps);
  expect(prepared.ok, JSON.stringify(prepared)).toBe(true);
  if (!prepared.ok) return;
  expect(prepared.input.environment).toMatchObject({ profileId: profile.id });
  expect(prepared.input.dependencies).toHaveLength(2);
  expect(prepared.input.preparedDeck).toMatch(
    /\.lib .+ mos-fs_hbt-bcs_res-wcs_cap-bcs/u,
  );
  expect(prepared.input.netlist).toContain("ng=2 m=3");
  expect(project).toEqual(before);
});

it("refuses generated SG13 devices on a SKY130 Profile before submitting a run", async () => {
  const { project, folder, entry } = sg13g2Project();
  folder.input.dependencies = [];
  entry.text = entry.text.replace(/^\.lib .+\n/mu, "");
  const document = project.documents[0]!;
  document.instances = document.instances.filter((i) => i.id !== "X1");
  for (const net of document.nets)
    net.terminals = net.terminals.filter((t) => t.instanceId !== "X1");
  project.externalSubcircuitDefinitions =
    project.externalSubcircuitDefinitions.filter(
      (d) => d.name !== "sg13g2_nand2_1",
    );
  folder.input.files.find((f) => f.path === folder.input.configPath)!.text =
    JSON.stringify({ version: 2, environment: { profileId: sky130.id } });
  const result = await prepareFolderExecutionInput(project, folder, {
    ...caps,
    profiles: [profiles[0]!],
    modelLibrary: { path: sky130.models.library.runtimePath, section: "tt" },
  });
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).toContain("MODEL_SOURCE_PROFILE_CONFLICT");
});

it("refuses a gate strength outside the qualified SG13 cells", async () => {
  const { project, folder } = sg13g2Project();
  project.externalSubcircuitDefinitions.find(
    (d) => d.name === "sg13g2_nand2_1",
  )!.name = "sg13g2_nand2_99";
  const result = await prepareFolderExecutionInput(project, folder, caps);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).toContain("STANDARD_CELL_UNSUPPORTED");
});
