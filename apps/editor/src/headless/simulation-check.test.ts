import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  linkSync,
  rmSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEmptyProject } from "@icm/model";
import { parseProject, serializeProject } from "@icm/project-protocol";
import sg13g2Profile from "../../../../packages/devices/src/processes/installed/profiles/sg13g2/profile.json" with { type: "json" };
import { dividerProjectText } from "../../../../worker/gallery-simulation-checks.test-support";
import {
  LOCAL_SG13G2_MODELS_ID,
  LOCAL_SG13G2_PROFILE_ID,
  LOCAL_SIMULATION_PROFILE_ID,
  localSimulationCheck,
  sg13g2Startup,
} from "./simulation-check";

/**
 * The divider's testbench under the SG13G2 Profile, mounting its models as
 * an SG13G2 testbench does.
 */
function sg13g2DividerText(spec: string): string {
  const project = parseProject(
    dividerProjectText("Divider", spec).replaceAll(
      LOCAL_SIMULATION_PROFILE_ID,
      LOCAL_SG13G2_PROFILE_ID,
    ),
  );
  const folder = project.simulationFolders[0]!;
  folder.input.dependencies.push({
    id: sg13g2Profile.models.id,
    sha256: sg13g2Profile.models.contentSha256,
    mountPath: "sg13.lib",
  });
  folder.input.files = folder.input.files.map((file) =>
    file.path === folder.input.entry
      ? {
          ...file,
          text: file.text.replace(
            '.include "circuit.spice"',
            '.lib "sg13.lib" nominal\n.include "circuit.spice"',
          ),
        }
      : file,
  );
  return serializeProject(project);
}

const temporary: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temporary.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/**
 * A stand-in for ngspice: it says its version, and for a deck copies its
 * startup file and the library mounted at sg13.lib to `seen`, then reports
 * vmid as ngspice's `meas` does.
 */
function fakeNgspice() {
  const directory = mkdtempSync(join(tmpdir(), "Gallery fixture "));
  temporary.push(directory);
  const seen = join(directory, "seen.json");
  const binary = join(
    directory,
    process.platform === "win32" ? "ngspice.exe" : "ngspice",
  );
  // Node under ngspice's name. A symlink keeps the libraries a dynamically
  // linked Node (Homebrew's) finds beside itself; Windows needs no such
  // library but a privilege for symlinks, so it gets a link or a copy.
  if (process.platform !== "win32") symlinkSync(process.execPath, binary);
  else
    try {
      linkSync(process.execPath, binary);
    } catch {
      copyFileSync(process.execPath, binary);
    }
  const script = join(directory, "fixture.cjs");
  writeFileSync(
    script,
    [
      'const fs = require("node:fs");',
      'if (process.argv[2] === "--version") { console.log("ngspice-46 : Circuit level simulation program"); process.exit(0); }',
      'if (process.argv[2] !== "-b") process.exit(1);',
      'const startup = fs.readFileSync(".spiceinit","utf8");',
      'const modules = startup.split("\\n").filter(line=>line.startsWith("osdi ")).map(line=>fs.readFileSync(line.slice(5),"utf8"));',
      'const source = startup.split("\\n").find(line=>line.startsWith("set sourcepath")).split(" ")[4];',
      'const corner = fs.readFileSync(require("node:path").join(source,"corner.spice"),"utf8");',
      "fs.writeFileSync(" +
        JSON.stringify(seen) +
        ', JSON.stringify({ startup, modules, corner, library: fs.readFileSync("sg13.lib", "utf8"), deck: fs.readFileSync(process.argv[3], "utf8") }));',
      'console.log("Circuit: divider");',
      'console.log("vmid                =  5.000000e-01");',
      "",
    ].join("\n"),
  );
  return {
    directory,
    seen,
    command: { ngspice: binary, ngspiceArgs: [script] },
  };
}

function sg13g2Libraries(directory: string) {
  const root = join(directory, "sg13g2");
  const models = join(root, "sg13g2.lib.spice");
  mkdirSync(join(root, "osdi"), { recursive: true });
  for (const module of sg13g2Profile.models.requiredOsdi)
    writeFileSync(join(root, module), "test module");
  writeFileSync(
    models,
    '.lib nominal\n.include "corner.spice"\n.endl nominal\n',
  );
  return {
    models,
    source: join(root, "models"),
    libraries: { [LOCAL_SG13G2_MODELS_ID]: models },
  };
}

function ngspiceOnPath(): boolean {
  return spawnSync("ngspice", ["--version"], { encoding: "utf8" }).status === 0;
}

const local = { ngspice: "ngspice", libraries: {} };
const at = () => new Date("2026-11-22T10:00:00.000Z");

describe("a Gallery testbench checked on this machine", () => {
  it("has nothing to run without a testbench", async () => {
    const empty = serializeProject(createEmptyProject("p", "Empty", "top"));
    expect(await localSimulationCheck(empty, local, at)).toEqual({
      kind: "verdict",
      check: {
        status: "no-testbench",
        checkedAt: "2026-11-22T10:00:00.000Z",
        rule: 1,
        simulator: null,
        reason: "no-testbench",
        origin: "local",
        folders: [],
      },
    });
  });

  // The wrong-engine case launches a real process for version detection.
  it("cannot run a folder of another Profile, or without ngspice", async () => {
    const divider = dividerProjectText("Divider", "vmid > 0 unit=V");
    expect(
      await localSimulationCheck(
        divider.replaceAll(LOCAL_SIMULATION_PROFILE_ID, "sg13g2-other"),
        local,
      ),
    ).toMatchObject({
      kind: "cannot-run",
      folder: "Divider DC",
      code: "profile-not-local",
    });
    for (const ngspice of [
      join(tmpdir(), "nonexistent", "ngspice"),
      process.execPath,
    ])
      expect(
        await localSimulationCheck(divider, {
          ngspice,
          libraries: {},
        }),
      ).toMatchObject({
        kind: "cannot-run",
        code: "ngspice-unavailable",
        message: expect.stringContaining(ngspice),
      });
  }, 15_000);

  // Skips cleanly where ngspice is absent.
  it.skipIf(!ngspiceOnPath())(
    "runs each folder with ngspice and judges it as the hosted check does",
    async () => {
      const pass = await localSimulationCheck(
        dividerProjectText("Divider", "vmid range 0.45 0.55 unit=V"),
        local,
        at,
      );
      expect(pass).toMatchObject({
        kind: "verdict",
        check: {
          status: "pass",
          rule: 1,
          origin: "local",
          simulator: expect.stringMatching(/^ngspice ngspice-/u),
          folders: [
            {
              name: "Divider DC",
              status: "pass",
              profileId: LOCAL_SIMULATION_PROFILE_ID,
              specs: [
                {
                  name: "vmid",
                  expected: "[0.45, 0.55]",
                  value: 0.5,
                  unit: "V",
                  judgment: "pass",
                },
              ],
            },
          ],
        },
      });
      const fail = await localSimulationCheck(
        dividerProjectText("Divider, tight", "vmid > 0.9 unit=V"),
        local,
        at,
      );
      expect(fail).toMatchObject({
        kind: "verdict",
        check: {
          status: "fail",
          reason: "outside-spec",
          folders: [
            {
              status: "fail",
              code: "outside-spec",
              specs: [{ name: "vmid", judgment: "failed", value: 0.5 }],
            },
          ],
        },
      });
    },
  );
});

describe("an SG13G2 testbench checked on this machine", () => {
  it("builds the SG13G2 ngspice startup file with OSDI modules under the local model root", () => {
    expect(sg13g2Startup("/opt/sg13g2")).toBe(
      [
        "set filetype=ascii",
        "set sourcepath = ( /opt/sg13g2/models )",
        "osdi /opt/sg13g2/osdi/psp103.osdi",
        "osdi /opt/sg13g2/osdi/psp103_nqs.osdi",
        "osdi /opt/sg13g2/osdi/r3_cmc.osdi",
        "",
      ].join("\n"),
    );
  });

  // Each case starts a real version probe and a batch process. Exercise both
  // verdicts without relaunching both processes twice per lookup mode.
  it.each([
    ["absolute path", "vmid range 0.45 0.55 unit=V", "pass"],
    ["name on PATH", "vmid > 0.9 unit=V", "fail"],
  ] as const)(
    "runs under the SG13G2 Profile with its models and OSDI via %s",
    async (lookup, spec, status) => {
      const { directory, seen, command } = fakeNgspice();
      vi.stubEnv(
        "PATH",
        [join(directory, "missing"), directory].join(delimiter),
      );
      if (lookup === "name on PATH") command.ngspice = "ngspice";
      const { models, source, libraries } = sg13g2Libraries(directory);
      mkdirSync(source);
      writeFileSync(join(source, "corner.spice"), "* synthetic corner");
      const result = await localSimulationCheck(
        sg13g2DividerText(spec),
        { ...command, libraries },
        at,
      );
      expect(result).toMatchObject({
        kind: "verdict",
        check: {
          status,
          ...(status === "fail" ? { reason: "outside-spec" } : {}),
          origin: "local",
          simulator: "ngspice ngspice-46",
          folders: [
            {
              name: "Divider DC",
              status,
              profileId: LOCAL_SG13G2_PROFILE_ID,
              specs: [
                {
                  name: "vmid",
                  value: 0.5,
                  judgment: status === "pass" ? "pass" : "failed",
                },
              ],
            },
          ],
        },
      });
      const run = JSON.parse(readFileSync(seen, "utf8"));
      const mount = run.startup.match(/\.\/sg13g2-[a-f0-9-]+/u)?.[0];
      expect(mount).toBeDefined();
      expect(run.startup).toBe(sg13g2Startup(mount));
      expect(run.modules).toEqual(
        sg13g2Profile.models.requiredOsdi.map(() => "test module"),
      );
      expect(run.corner).toBe("* synthetic corner");
      expect(run.library).toBe(readFileSync(models, "utf8"));
      expect(run.deck).toMatch(/^\.lib "sg13\.lib" nominal$/mu);
    },
    // Include cold child-process startup on busy CI hosts.
    15_000,
  );

  it("cannot run without the SG13G2 models directory even with a library and OSDI", async () => {
    const { command, directory } = fakeNgspice();
    const { libraries, source } = sg13g2Libraries(directory);
    const result = await localSimulationCheck(
      sg13g2DividerText("vmid > 0 unit=V"),
      { ...command, libraries },
      at,
    );
    expect(result).toMatchObject({
      kind: "cannot-run",
      folder: "Divider DC",
      code: "simulation-dependency-unavailable",
      message: expect.stringContaining(source),
    });
    expect(result).not.toHaveProperty("check");
  });

  it("cannot run without the SG13G2 library", async () => {
    const { command, directory } = fakeNgspice();
    for (const libraries of [
      {},
      { [LOCAL_SG13G2_MODELS_ID]: join(directory, "missing.lib") },
    ])
      expect(
        await localSimulationCheck(
          sg13g2DividerText("vmid > 0 unit=V"),
          {
            ...command,
            libraries,
          },
          at,
        ),
      ).toMatchObject({
        kind: "cannot-run",
        folder: "Divider DC",
        code: "simulation-dependency-unavailable",
        message: expect.stringMatching(/sg13g2/iu),
      });
  });
});
