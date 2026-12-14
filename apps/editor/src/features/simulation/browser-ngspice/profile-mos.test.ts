import { readFile } from "node:fs/promises";
import { liveAgentEditor } from "../../../agent/live-agent-editor.test-support";
import { it, expect } from "vitest";
import { importSpiceSources } from "@icm/spice";
import { createSimulationFolder } from "@icm/model";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { createDesignNetlistExport } from "@icm/netlist";
import {
  prepareFolderExecutionInput,
  type ExecutionInput,
} from "@icm/simulation-service";
import {
  BROWSER_NGSPICE_PROFILE as sky,
  BROWSER_SG13G2_PROFILE as ihp,
} from "./browser-ngspice-environment";
import { createBrowserNgspiceExecutor } from "./browser-ngspice-executor";
import {
  inProcessWorker,
  rawInput,
  repository,
} from "./browser-ngspice.test-support";

const fixture = (file: string) =>
  readFile(
    new URL(
      "packages/devices/src/processes/installed/qualification/netlists/profile-mos/" +
        file,
      repository,
    ),
    "utf8",
  );
// Structural equivalence ignores argument order, never node order or presence.
function calls(text: string) {
  return text
    .split(/\r?\n/)
    .filter((line) => /^X/i.test(line))
    .map((line) => {
      const tokens = line
        .replace(/[(){}]/g, "")
        .replace(/\s*\+\s*/g, "+")
        .trim()
        .split(/\s+/);
      return [...tokens.slice(0, 6), ...tokens.slice(6).sort()].join(" ");
    })
    .sort();
}
const executor = createBrowserNgspiceExecutor(inProcessWorker);
async function measure(input: ExecutionInput) {
  const { result } = await executor.execute(input, crypto.randomUUID());
  expect(result.outcome, result.log).toEqual({ status: "completed" });
  const value = (key: string) => {
    const line = result.log
      .split(/\r?\n/)
      .find((l) => l.startsWith(key + " ="));
    const n = Number(line?.split("=")[1]);
    expect(Number.isFinite(n), key + " " + result.log).toBe(true);
    return n;
  };
  return {
    id: value("id"),
    single: value("single"),
    copies: value("copies"),
    wrong: value("wrong"),
    boundary: value("boundary"),
    series: value("series"),
    low: value("low"),
    mid: value("mid"),
    high: value("high"),
    endpt: value("endpt"),
    slope: value("slope"),
    cbase: value("cbase"),
    czero: value("czero"),
    carea: value("carea"),
    cseries: value("cseries"),
  };
}

for (const pdk of [sky, ihp]) {
  const sections =
    pdk === sky
      ? sky.qualifiedScope.sections
      : ihp.qualifiedScope.sections.filter(
          (c) =>
            c === "nominal" ||
            /^mos-(ff|ss|fs|sf)_hbt-typ_res-typ_cap-typ$/.test(c),
        );
  // Only these eight devices use the restricted-channel reference matrix.
  const restricted = new Set(
    [
      "nfet_03v3_nvt",
      "nfet_05v0_nvt",
      "nfet_g5v0d16v0",
      "pfet_g5v0d16v0",
      "nfet_20v0",
      "nfet_20v0_nvt",
      "nfet_20v0_zvt",
      "pfet_20v0",
    ].map((name) => "sky130_fd_pr__" + name),
  );
  for (const master of pdk.qualifiedScope.devices.filter((m) =>
    /fet_|_[np]mos$/.test(m),
  )) {
    if (restricted.has(master)) {
      it(master + " has independent OP and junction controls", async () => {
        const rows = JSON.parse(
          await readFile(
            new URL(
              "packages/devices/src/processes/installed/qualification/fixtures/process-references/sky130.json",
              repository,
            ),
            "utf8",
          ),
        ) as {
          master: string;
          section: string;
          stimulus: string;
          circuit: string;
        }[];
        const samples = rows.filter((r) => r.master === master);
        expect(
          samples
            .filter((r) => r.stimulus.includes("\nop\n"))
            .map((r) => r.section)
            .sort(),
        ).toEqual(["ff", "ss", "tt"]);
        const ac = samples.filter(
          (r) => r.section === "tt" && r.stimulus.includes("\nac "),
        );
        expect(ac).toHaveLength(3);
        for (const key of ["ad", "as", "pd", "ps", "nrd", "nrs"]) {
          expect(
            ac
              .map(
                (r) =>
                  r.circuit
                    .split(" ")
                    .find((token) => token.startsWith(key + "=")) ?? "",
              )
              .sort(),
          ).toEqual(["", key + "=0", key + "=2"]);
        }
      });
      continue;
    }
    it.each(sections)(
      master + " %s",
      async (corner) => {
        const sign = /pfet|pmos/.test(master) ? -1 : 1;
        const native = await fixture(master + ".sp");
        const bench = (
          await fixture(
            pdk === sky ? "sky130-testbench.spice" : "sg13g2-testbench.spice",
          )
        )
          .replace("SECTION", corner)
          .replaceAll("POLARITY", String(sign))
          .replaceAll("BIAS", String(0.9 * sign));
        const authored = native
          .replace("ad=2p", "ad={1p+1p}")
          .replace("ad=2 ", "ad={1+1} ")
          .replace("nrs=3", "nrs={2+1}");
        const imported = await importSpiceSources(
          [
            {
              path: "probe.sp",
              bytes: new TextEncoder().encode(authored.replace("w=2", "w=3")),
            },
          ],
          "probe.sp",
        );
        const { controller, client } = liveAgentEditor({
          project: imported.project!,
        });
        await client.connect("session-1.code");
        const changed = await client.applyActions([
          {
            kind: "set-property",
            target: { kind: "instance", reference: "Xbase" },
            set: { w: "2u" },
          },
        ]);
        expect(changed, JSON.stringify(changed)).toMatchObject({ ok: true });
        const project = parseProject(serializeProject(controller.project));
        const device = project.documents
          .find((d) => d.id === project.topDocumentId)!
          .instances.find((i) => i.reference === "Xbase")!;
        expect(device.symbolId).toBe(sign === 1 ? "nmos" : "pmos");
        expect(device.netlist!.parameters.w).toBe("2u");
        for (const format of ["spice", "spectre"] as const) {
          const exported = createDesignNetlistExport(project, { format });
          if (exported.status !== "ready")
            throw Error(JSON.stringify(exported.diagnostics));
          const preview = createDesignNetlistExport(project, {
            format,
            includeLocations: true,
            includeNodeLocations: true,
          });
          if (preview.status !== "ready")
            throw Error(JSON.stringify(preview.diagnostics));
          expect(preview.file.text).toEqual(exported.file.text);
          expect(calls(exported.file.text)).toEqual(calls(authored));
        }
        const folder = createSimulationFolder({
          id: "mos",
          name: "probe",
          documentId: project.topDocumentId,
          profileId: pdk.id,
          engine: "ngspice",
        });
        folder.input.circuitBindings[0]!.emission = "subcircuit";
        folder.input.files.find((f) => f.path === folder.input.entry)!.text =
          bench;
        folder.input.dependencies.push({
          id: pdk.models.id,
          sha256: pdk.models.contentSha256,
          mountPath: "models.lib",
        });
        const prepared = await prepareFolderExecutionInput(
          project,
          folder,
          await executor.capabilities(pdk.id),
        );
        if (!prepared.ok) throw Error(JSON.stringify(prepared));
        expect(calls(prepared.input.netlist)).toEqual(calls(authored));
        const deck = bench
          .replace('.include "circuit.spice"', native)
          .replace("1.099 1.101 0.001", "1.0995 1.1005 0.0005")
          .replace("*0.002", "*0.001");
        const expected = await measure({
          ...rawInput(deck),
          environment: { profileId: pdk.id },
          dependencies: folder.input.dependencies,
          collection: { rawfile: "result.raw" },
        });
        const actual = await measure(prepared.input);
        for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
          const tol =
            key === "slope"
              ? Math.abs(expected.slope) * 0.001 + 1e-10
              : ["cbase", "czero", "carea", "cseries"].includes(key)
                ? 1e-5
                : 1e-11;
          expect(Math.abs(actual[key] - expected[key]), key).toBeLessThan(tol);
        }
        expect(actual.id * sign).toBeGreaterThan(0);
        expect(actual.slope).toBeGreaterThan(0);
        expect(Math.abs(actual.endpt - actual.id)).toBeLessThan(1e-11);
        expect(Math.abs(actual.single - actual.id)).toBeGreaterThan(1e-11);
        expect(Math.abs(actual.cbase - actual.czero)).toBeLessThan(1e-5);
        if (pdk === sky)
          expect(Math.abs(actual.series - actual.id)).toBeGreaterThan(1e-11);
        else expect(Math.abs(actual.cseries - actual.cbase)).toBeLessThan(1e-5);
        expect(Math.abs(actual.copies - 2 * actual.id)).toBeLessThan(1e-10);
        expect(Math.abs(actual.wrong - actual.id)).toBeGreaterThan(1e-10);
        expect(Math.abs(actual.carea - actual.czero)).toBeGreaterThan(0.01);
        for (const analysis of ["op", "dc", "ac"])
          expect(prepared.qualification.devices).toContainEqual(
            expect.objectContaining({
              master,
              analysis,
              corner,
              status: "reference-tested",
            }),
          );
      },
      60000,
    );
  }
}

it.each([
  ["sky130_fd_pr__pfet_01v8_hvt", "Vsat"],
  ["sky130_fd_pr__pfet_g5v0d10v5", "Pclm"],
])(
  "reports the pinned TT bin failure for %s",
  async (master, parameter) => {
    const input = rawInput(`Two fingers at W=4 um and L=0.5 um
.lib "models.lib" tt
X1 d g 0 0 ${master} w=4 l=0.5 nf=2
Vd d 0 -0.9
Vg g 0 -1.1
.temp 27
.control
op
write out.raw i(vd)
.endc
.end`);
    const { result } = await executor.execute(
      {
        ...input,
        dependencies: [
          {
            id: sky.models.id,
            sha256: sky.models.contentSha256,
            mountPath: "models.lib",
          },
        ],
      },
      crypto.randomUUID(),
    );
    expect(result.outcome.status).toBe("failed");
    expect(result.log).toContain("Fatal: " + parameter);
  },
  30000,
);
