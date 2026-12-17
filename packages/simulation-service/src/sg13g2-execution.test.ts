import { expect, it } from "vitest";
import { prepareFolderExecutionInput } from "./prepare-input.js";
import { CapabilitiesSchema } from "./contract.js";
import { sg13g2Project } from "../test-support/sg13g2-project.js";
import { newFolderProfile } from "@icm/netlist";
import profile from "../../../packages/devices/src/processes/installed/profiles/sg13g2/profile.json";
import sky130 from "../../../packages/devices/src/processes/installed/profiles/hosted-sky130-profile.json";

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

it("locates an experiment declaration that captures a placed PDK master", async () => {
  const { project, folder, entry } = sg13g2Project();
  entry.text = entry.text.replace(
    '.include "circuit.spice"',
    '.subckt sg13_lv_nmos d g s b\nRwrong d s 10k\n.ends\n.include "circuit.spice"',
  );
  const result = await prepareFolderExecutionInput(project, folder, caps);
  expect(result).toMatchObject({
    ok: false,
    error: {
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "MODEL_SOURCE_NAME_CONFLICT",
          primary: expect.objectContaining({
            kind: "instance",
            objectId: "MN",
          }),
          source: expect.objectContaining({
            scope: "authored",
            path: entry.path,
            line: 3,
          }),
        }),
      ]),
    },
  });
});

it("changes the SG13 corner around the same authored devices and flags an unverified trial", async () => {
  const { project, folder, entry } = sg13g2Project();
  const doc = project.documents[0]!;
  doc.instances.push({
    id: "load",
    reference: "CLOAD",
    symbolId: "capacitor",
    placement: null,
    netlist: {
      binding: { kind: "primitive", deviceClass: "capacitor" },
      parameters: { value: "2p" },
    },
  });
  for (const [id, pinName] of [
    ["out", "1"],
    ["VSS", "2"],
  ] as const)
    doc.nets
      .find((net) => net.id === id)!
      .terminals.push({ instanceId: "load", pinName });
  entry.text = entry.text.replace("\nop\n", "\ntran 1n 5n\n");
  const saved = structuredClone(project);
  const original = await prepareFolderExecutionInput(project, folder, caps);
  const copy = structuredClone(project);
  const nominalFolder = copy.simulationFolders[0]!;
  nominalFolder.input.files.find((f) => f.path === entry.path)!.text =
    entry.text.replace("mos-fs_hbt-bcs_res-wcs_cap-bcs", "nominal");
  const nominal = await prepareFolderExecutionInput(copy, nominalFolder, caps);
  if (!original.ok || !nominal.ok)
    throw Error(JSON.stringify({ original, nominal }));
  expect(original.input.netlist).toMatch(/^CLOAD out \S+ 2p$/im);
  expect(original.input.netlist).toMatch(
    /^XMN \S+ \S+ \S+ \S+ sg13_lv_nmos w=2u l=500n ng=2 m=3$/im,
  );
  expect(nominal.input.netlist).toBe(original.input.netlist);
  expect(nominal.input.preparedDeck).toContain('.lib "sg13.lib" nominal');
  expect(nominal.qualification.devices).toContainEqual(
    expect.objectContaining({
      master: "sg13_lv_nmos",
      analysis: "tran",
      corner: "nominal",
      status: "unverified",
      references: [],
    }),
  );
  expect(nominal.qualification.devices).toContainEqual(
    expect.objectContaining({
      master: expect.stringMatching(/^dut$/i),
      source: "project",
    }),
  );
  expect(nominal.warnings).toContainEqual(
    expect.stringMatching(/unverified.*sg13_lv_nmos/i),
  );
  expect(project).toEqual(saved);
});

it("locates unsupported diffusion squares on the authored IHP call while respecting a local wrapper", async () => {
  const { project, folder, entry } = sg13g2Project();
  entry.text = entry.text.replace(
    '.include "circuit.spice"',
    [
      ".subckt private d g",
      ".subckt sg13_hv_nmos d g s b nrd=1",
      "Rlocal d s 1k",
      ".ends",
      "Xprivate d g 0 0 sg13_hv_nmos nrd=2",
      ".ends private",
      "Xcontrol d g private",
      "Xbad d g 0 0 sg13_hv_nmos NRD=0 nrs=1",
      '.include "circuit.spice"',
    ].join("\n"),
  );
  const result = await prepareFolderExecutionInput(project, folder, caps);
  expect(result).toMatchObject({
    ok: false,
    error: {
      diagnostics: [
        expect.objectContaining({
          code: "MODEL_CALL_PARAMETER_CONFLICT",
          message: expect.stringMatching(/Xbad.*sg13_hv_nmos.*nrd.*nrs/i),
          source: expect.objectContaining({ scope: "authored", line: 10 }),
        }),
      ],
    },
  });
});
