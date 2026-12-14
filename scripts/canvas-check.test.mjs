import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { bundleHeadless } from "./lib/headless-bundle.mjs";
import { dividerProjectText } from "../worker/gallery-simulation-checks.test-support.ts";

const dir = mkdtempSync(join(tmpdir(), "canvas check "));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
function check(manifest = "runtime.json") {
  const result = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, "canvas-local.mjs"),
      "check",
      dir,
      "--version",
      "0.17.163",
      "--runtime",
      join(dir, manifest),
      "--json",
    ],
    { encoding: "utf8", env: { ...process.env, ANALOG_CANVAS_HOME: dir } },
  );
  return { exit: result.status, report: JSON.parse(result.stdout) };
}
it("does not install a missing offline runtime", () => {
  expect(check("absent.json")).toMatchObject({
    exit: 2,
    report: { format: 1, reason: "missing-dependency" },
  });
});
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const file = (path) => ({
  path: resolve(path),
  sha256: hash(readFileSync(path)),
});
const root = "apps/editor/src/features/simulation/browser-ngspice";
let runtime;
const projectPath = join(dir, "project.icproj.json");
function run(text, changes = {}) {
  writeFileSync(projectPath, text);
  writeFileSync(
    join(dir, "runtime.json"),
    JSON.stringify({ ...runtime, projectSha256: hash(text), ...changes }),
  );
  const result = check();
  expect(readFileSync(projectPath, "utf8")).toBe(text);
  return result;
}
const good = () => dividerProjectText("Divider", "vmid range 0.45 0.55 unit=V");
beforeAll(async () => {
  runtime = {
    format: 1,
    version: "0.17.163",
    headless: file(await bundleHeadless(join(dir, "build"))),
    profile: file(
      "packages/devices/src/processes/installed/profiles/hosted-sky130-profile.json",
    ),
    loader: file(root + "/vendor/ngspice.mjs"),
    wasm: file(root + "/vendor/ngspice.wasm"),
    spinit: file(root + "/vendor/spinit"),
    models: resolve(
      "packages/devices/src/processes/installed/models/sky130-continuous",
    ),
  };
}, 90000);
it("checks one bound Testbench with the real SKY130 runtime offline", () => {
  expect(run(good())).toMatchObject({
    exit: 0,
    report: {
      reason: null,
      measurements: [{ name: "vmid", value: 0.5, unit: "V" }],
    },
  });
}, 90000);
it("distinguishes a failed Spec from a missing measurement", () => {
  expect(
    run(dividerProjectText("Divider", "vmid range 2 3 unit=V")),
  ).toMatchObject({ exit: 1, report: { reason: "outside-spec" } });
  expect(
    run(dividerProjectText("Divider", "absent range 2 3 unit=V")),
  ).toMatchObject({ exit: 3, report: { reason: "measurement-missing" } });
}, 30000);

it("refuses altered inputs and dependencies before running", () => {
  const text = good();
  expect(run(text, { projectSha256: "0".repeat(64) }).report.reason).toBe(
    "project-mismatch",
  );
  expect(
    run(text, { wasm: { ...runtime.wasm, sha256: "0".repeat(64) } }).report
      .reason,
  ).toBe("integrity");
  expect(run(text, { models: dir }).report.reason).toBe("integrity");
  expect(run(text, { models: join(dir, "missing") })).toMatchObject({
    exit: 2,
    report: { reason: "missing-dependency" },
  });
}, 30000);
it("requires exactly one saved SKY130 experiment", () => {
  const p = JSON.parse(good());
  const [f] = p.simulationFolders;
  for (const folders of [[], [f, { ...f, id: "second", name: "Other" }]]) {
    expect(
      run(JSON.stringify({ ...p, simulationFolders: folders })),
    ).toMatchObject({ exit: 4, report: { reason: "folder-count" } });
  }
  expect(
    run(good().replace("sky130-core-continuous-ngspice46-v1", "other-profile")),
  ).toMatchObject({ exit: 4, report: { reason: "unsupported-profile" } });
}, 30000);
it("rejects an absent Spec and a timed out run", () => {
  expect(run(good().replace("* @spec", "* example"))).toMatchObject({
    exit: 4,
    report: { reason: "no-specs" },
  });
  expect(run(good(), { timeoutMs: 1 })).toMatchObject({
    exit: 4,
    report: { reason: "run-timed-out" },
  });
}, 30000);
it("does not certify a nonfinite result", () => {
  const overflow = good().replace(
    "meas dc vmid find v(mid)",
    "let big = v(mid)*1e200*1e200\\nmeas dc vmid find big",
  );
  expect(run(overflow)).toMatchObject({
    exit: 4,
    report: { reason: "run-failed", measurements: [{ value: null }] },
  });
}, 30000);
it("never installs for a check with flags first, a missing helper or an unusable temp root", () => {
  const cli = join(import.meta.dirname, "canvas-local.mjs");
  const single = join(dir, "standalone.mjs");
  writeFileSync(single, readFileSync(cli));
  const badTemp = join(dir, "not-a-dir");
  writeFileSync(badTemp, "");
  const args = [
    "check",
    dir,
    "--runtime",
    join(dir, "missing-runtime"),
    "--json",
  ];
  for (const [launcher, argv, env, exit] of [
    [cli, ["--version", "0.17.163", ...args], {}, 2],
    [cli, ["--json", ...args.slice(0, -1), "--version", "0.17.163"], {}, 2],
    [single, [...args, "--version", "0.17.163"], {}, 2],
    [
      cli,
      [...args, "--version", "0.17.163"],
      { TMP: badTemp, TEMP: badTemp, TMPDIR: badTemp },
      4,
    ],
  ]) {
    const p = spawnSync(process.execPath, [launcher, ...argv], {
      encoding: "utf8",
      env: { ...process.env, ANALOG_CANVAS_HOME: dir, ...env },
    });
    expect(p.stderr).toBe("");
    expect(JSON.parse(p.stdout)).toMatchObject({ format: 1, exit });
    expect(p.status).toBe(exit);
  }
}, 30000);
it("fails closed when the headless report may omit Spec rows", () => {
  const specs = Array.from(
    { length: 25 },
    (_, i) => "* @spec s" + i + " range 0 1 unit=V",
  ).join("\\n");
  const text = good().replace("* @spec vmid range 0.45 0.55 unit=V", specs);
  expect(run(text)).toMatchObject({
    exit: 4,
    report: { reason: "spec-limit" },
  });
}, 30000);
