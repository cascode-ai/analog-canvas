import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const profileId = "sky130-core-continuous-ngspice46-v1";

// Copy only the bytes we verified. Never load executable code from the Project.
function stage(runtime, base, temp, identity) {
  const digests = {
    node: sha(readFileSync(process.execPath)),
    adapter: sha(
      readFileSync(join(import.meta.dirname, "../canvas-check-wasm.mjs")),
    ),
  };
  const asset = (key, name) => {
    const ref = runtime[key];
    const bytes = readFileSync(resolve(base, ref.path));
    digests[key] = sha(bytes);
    if (digests[key] !== ref.sha256) throw new Error("integrity");
    if (name) writeFileSync(join(temp, name), bytes);
    return bytes;
  };
  const profile = JSON.parse(asset("profile"));
  asset("headless", "headless.mjs");
  asset("loader", "ngspice.mjs");
  asset("wasm", "ngspice.wasm");
  asset("spinit", "spinit");
  const models = resolve(base, runtime.models);
  const target = join(temp, "models");
  mkdirSync(target);
  const tree = createHash("sha256");
  for (const name of readdirSync(models)
    .filter((n) => n.endsWith(".spice"))
    .sort()) {
    const bytes = readFileSync(join(models, name));
    tree
      .update(JSON.stringify(name) + "\0" + bytes.length + "\0")
      .update(bytes)
      .update("\0");
    writeFileSync(join(target, name), bytes);
  }
  digests.modelTree = tree.digest("hex");
  identity.sha256 = digests;
  if (
    profile.id !== profileId ||
    digests.wasm !== profile.browser.simulator.binarySha256 ||
    digests.modelTree !== profile.browser.models.contentSha256
  )
    throw new Error("integrity");
  identity.profileId = profileId;
  identity.profileModelDeclaration = profile.models.contentSha256;
  return join(target, "sky130.lib.spice");
}

export async function checkWorkspace(args) {
  const identity = { format: 1, node: process.version };
  const result = (exit, reason) => ({ ...identity, exit, reason });
  const temp = mkdtempSync(join(tmpdir(), "canvas-check-"));
  try {
    const { positionals, values: flags } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        version: { type: "string" },
        runtime: { type: "string" },
        json: { type: "boolean" },
      },
    });
    const [dir] = positionals;
    identity.version = flags.version;
    if (
      positionals.length !== 1 ||
      !dir ||
      !flags.runtime ||
      !flags.json ||
      !/^\d+\.\d+\.\d+$/u.test(flags.version)
    )
      return result(4, "usage");
    const bytes = readFileSync(flags.runtime);
    identity.runtimeSha256 = sha(bytes);
    const runtime = JSON.parse(bytes);
    if (runtime.format !== 1 || runtime.version !== flags.version)
      return result(4, "runtime-version");
    if (runtime.conditions !== undefined) {
      if (
        typeof runtime.conditions !== "string" ||
        runtime.conditions.length > 512
      )
        return result(4, "invalid-conditions");
      identity.declaredConditions = runtime.conditions;
    }
    const project = readFileSync(join(dir, "project.icproj.json"));
    identity.projectSha256 = sha(project);
    if (runtime.projectSha256 !== identity.projectSha256)
      return result(4, "project-mismatch");
    const library = stage(
      runtime,
      dirname(resolve(flags.runtime)),
      temp,
      identity,
    );
    const headless = await import(
      pathToFileURL(join(temp, "headless.mjs")).href
    );
    const text = project.toString("utf8");
    const folders = headless.parseProject(text).simulationFolders;
    if (folders.length !== 1) return result(4, "folder-count");
    const { input, id } = folders[0];
    identity.folderId = id;
    const config = JSON.parse(
      input.files.find((f) => f.path === input.configPath).text,
    );
    if (input.kind !== "source" || config.environment.profileId !== profileId)
      return result(4, "unsupported-profile");
    const timeoutMs = runtime.timeoutMs ?? 30000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000)
      return result(4, "invalid-timeout");
    if (
      input.dependencies.some(
        (dep) =>
          dep.id !== headless.LOCAL_SIMULATION_MODELS_ID ||
          dep.sha256 !== identity.profileModelDeclaration,
      )
    )
      return result(4, "unsupported-dependency");
    if (input.dependencies.length > 1)
      return result(4, "unsupported-dependency");
    const mount = input.dependencies[0]?.mountPath ?? "";
    const response = await headless.localSimulationCheck(text, {
      ngspice: process.execPath,
      ngspiceArgs: [
        join(import.meta.dirname, "../canvas-check-wasm.mjs"),
        temp,
        mount,
      ],
      libraries: { [headless.LOCAL_SIMULATION_MODELS_ID]: library },
      timeoutMs,
    });
    const receipt = join(temp, "receipt.json");
    if (existsSync(receipt))
      identity.preparedSha256 = JSON.parse(readFileSync(receipt));
    if (response.kind === "cannot-run")
      return result(
        response.code === "simulation-dependency-unavailable" ? 2 : 4,
        response.code,
      );
    const { check } = response;
    identity.simulator = check.simulator;
    identity.measurements = check.folders[0].specs;
    if (check.status === "error") return result(4, check.reason);
    // The release truncates at 24 and has no completeness flag.
    if (identity.measurements.length >= 24) return result(4, "spec-limit");
    if (identity.measurements.some((m) => m.reason === "measurement-missing"))
      return result(3, "measurement-missing");
    if (identity.measurements.some((m) => m.judgment === "not-evaluated"))
      return result(4, check.reason ?? "invalid-spec");
    if (check.reason === "outside-spec") return result(1, check.reason);
    if (
      check.status === "pass" &&
      identity.measurements.length &&
      identity.measurements.every((m) => Number.isFinite(m.value))
    )
      return result(0, null);
    return result(4, check.reason ?? "invalid-measurement");
  } catch (error) {
    if (error.code === "ENOENT") return result(2, "missing-dependency");
    return result(
      4,
      error.message === "integrity" ? "integrity" : "invalid-check",
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
