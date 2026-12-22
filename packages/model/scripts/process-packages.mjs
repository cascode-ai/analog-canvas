import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { processInstallRoot } from "../../../scripts/lib/pdk-archive.mjs";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { processDevicesSchema } from "./process-device-schema.mjs";
import { format } from "prettier";

const root = resolve(import.meta.dirname, "../../..");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const slug = z.string().regex(/^[a-z][a-z0-9_]*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const processManifestSchema = z.strictObject({
  contractVersion: z.literal(1),
  id: slug.max(128),
  label: z.string().min(1),
  order: z.number().int(),
  libraryId: slug,
  revision: z.string().regex(/^[a-f0-9]{40,64}$/),
  source: z.url(),
  license: z.string().min(1),
  targets: z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/), z.string().min(1)),
  drainExtended: z
    .strictObject({ ndmos: z.string(), pdmos: z.string() })
    .optional(),
  profile: z.string().regex(/^(?:[a-z0-9_-]+\/)?[a-z0-9_-]+\.json$/),
  directory: z.string().regex(/^[a-z0-9_-]+$/),
  engine: z.enum(["builtin", "osdi"]),
  evidence: z.strictObject({
    model: digest,
    simulator: digest,
    startup: digest,
    references: digest,
    inputs: z
      .array(z.string().regex(/^(?:[a-z0-9_-]+\/)+[a-z0-9_.-]+$/iu))
      .default([]),
  }),
  masterPrefixes: z.array(slug).default([]),
  legacyUnlisted: z.boolean().optional(),
  shortNamePrefix: slug.optional(),
  equivalentCoreMos: slug.optional(),
  trialSymbols: z.array(slug).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export function processPackageSchemas() {
  return {
    version: 1,
    manifest: z.toJSONSchema(processManifestSchema),
    devices: z.toJSONSchema(processDevicesSchema),
  };
}

export function verifyAssets(
  pkg,
  profile,
  fail,
  assetRoot = processInstallRoot,
) {
  const browser = join(
    root,
    "apps/editor/src/features/simulation/browser-ngspice",
  );
  const folder = join(assetRoot, "models", pkg.directory);
  const osdi = pkg.engine === "osdi";
  if (osdi && (pkg.id !== "sg13g2" || pkg.directory !== pkg.id))
    fail("unsupported OSDI implementation");
  const cells = profile.cellLibraries.map((c) =>
    posix.basename(c.library.runtimePath),
  );
  const paths = readdirSync(folder, { recursive: true })
    .map((path) => path.replaceAll("\\", "/"))
    .filter(
      (path) =>
        !cells.includes(path) &&
        (osdi
          ? /^(?:models\/.+\.lib|osdi\/.+\.osdi|[^/]+\.lib\.spice)$/
          : /^[^/]+\.spice$/
        ).test(path),
    )
    .sort();
  const hash = createHash("sha256");
  for (const path of paths) {
    const bytes = readFileSync(join(folder, path));
    hash
      .update(JSON.stringify(path) + "\0" + bytes.length + "\0")
      .update(bytes)
      .update("\0");
  }
  const sha = (file) =>
    createHash("sha256").update(readFileSync(file)).digest("hex");
  if (hash.digest("hex") !== pkg.evidence.model)
    fail("model bytes differ from pinned evidence");
  if (!paths.includes(posix.basename(profile.models.library.runtimePath)))
    fail("missing model entry file");
  const entry = posix.basename(profile.models.library.runtimePath);
  const sections = new Set();
  // A section adapter may refer to a neighbouring file or a file in the
  // engine sourcepath. Every referenced byte has to be in this package.
  for (const path of paths.filter((name) => /\.(spice|lib)$/u.test(name))) {
    const text = readFileSync(join(folder, path), "utf8");
    for (const match of text.matchAll(
      /^[ \t]*\.(include|inc|lib)[ \t]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;$]+?)(?=\s|;|\$|\/\/|$))([^\r\n]*)/gimu,
    )) {
      const [, directive, quoted, single, bare, rest] = match;
      const dependency = quoted ?? single ?? bare;
      // Match the SPICE reader's inline comments after the first field.
      if (
        directive.toLowerCase() === "lib" &&
        /^\s*(?:$|[;$]|\/\/)/u.test(rest)
      ) {
        if (path === entry) sections.add(dependency);
        continue;
      }
      if (
        ![
          posix.join(posix.dirname(path), dependency),
          dependency,
          ...(osdi ? [posix.join("models", dependency)] : []),
        ].some((name) => paths.includes(name))
      )
        fail("missing model dependency " + dependency + " from " + path);
    }
  }
  for (const section of profile.models.library.sections)
    if (!sections.has(section)) fail("missing native section " + section);
  if (
    sha(join(browser, "vendor", osdi ? pkg.directory : "", "ngspice.wasm")) !==
    pkg.evidence.simulator
  )
    fail("simulator bytes differ from pinned evidence");
  const startup = osdi
    ? join(folder, pkg.directory + ".spiceinit")
    : join(root, "containers/ngspice/hosted.spiceinit");
  if (sha(startup) !== pkg.evidence.startup)
    fail("startup bytes differ from pinned evidence");
  for (const dependency of profile.models.requiredOsdi ?? [])
    if (!paths.includes(dependency)) fail("missing OSDI " + dependency);
  for (const [index, name] of cells.entries()) {
    const file = join(assetRoot, "cells", pkg.id, name);
    if (sha(file) !== profile.cellLibraries[index].contentSha256)
      fail("cell bytes differ for " + name);
  }
}

// Existing keys are immutable across compatible package revisions. An
// incompatible change needs a migration and an explicit review of the lock.
export function electricalInterfaces(definitions) {
  return Object.fromEntries(
    definitions.map((device) => {
      const { id, parameters, ...binding } = device;
      const electrical = parameters.map((parameter) => {
        const fields = { ...parameter };
        for (const field of ["label", "help", "placeholder", "editor"])
          delete fields[field];
        return fields;
      });
      return [
        id,
        createHash("sha256")
          .update(JSON.stringify([binding, electrical]))
          .digest("hex"),
      ];
    }),
  );
}

/** Validate the serializable declaration without changing bytes or key order. */
export function validateElectricalInterfaces(deviceData, expected) {
  processDevicesSchema.parse(deviceData);
  const actual = electricalInterfaces(deviceData.devices);
  if (
    Object.keys(actual).length !== deviceData.devices.length ||
    JSON.stringify(Object.entries(actual).sort()) !==
      JSON.stringify(Object.entries(expected).sort())
  )
    throw Error(
      "Device definition differs from its electrical interface fingerprints",
    );
}

function validateInstalledInterfaces(pkg, assetRoot) {
  const directory = join(assetRoot, "devices", pkg.id);
  validateElectricalInterfaces(
    read(join(directory, "devices.json")),
    read(join(directory, "interfaces.json")),
  );
}

export function assertCompatibleInterfaces(previous, current) {
  for (const [id, fingerprint] of Object.entries(previous))
    if (current[id] !== fingerprint)
      throw Error("Changed saved electrical interface " + id);
}

export function referenceDigest(
  pkg,
  profile,
  evidence = join(processInstallRoot, "qualification"),
) {
  const hash = createHash("sha256").update(
    JSON.stringify([
      pkg.id,
      pkg.contractVersion,
      pkg.revision,
      pkg.libraryId,
      profile.id,
      profile.browser.platform,
      profile.simulator.version,
      profile.browser.simulator.binarySha256,
      profile.browser.models.contentSha256,
      profile.startup.contentSha256,
      profile.qualifiedScope,
      profile.browser.references,
    ]),
  );
  for (const path of new Set([
    ...profile.browser.references.map((ref) => ref.fixture),
    ...pkg.evidence.inputs,
  ])) {
    const bytes = readFileSync(join(evidence, path));
    hash
      .update(JSON.stringify(path) + "\0" + bytes.length + "\0")
      .update(bytes);
  }
  return hash.digest("hex");
}

export function validateProcessPackages(
  values,
  readProfile = read,
  assetRoot = processInstallRoot,
) {
  const evidence = join(assetRoot, "qualification");
  const seen = new Set(["id:abstract", "id:custom", "id:ics55", "id:gpdk045"]);
  return values
    .map((value) => {
      const result = processManifestSchema.safeParse(value);
      if (!result.success)
        throw Error(String(value.id) + ": " + result.error.message);
      const p = result.data;
      const profile = readProfile(join(assetRoot, "profiles", p.profile));
      const fail = (field) => {
        throw Error(p.id + ": " + field);
      };
      for (const [key, id] of Object.entries({
        id: p.id,
        libraryId: p.libraryId,
        profile: profile.id,
        directory: p.directory,
      })) {
        if (seen.has(key + ":" + id)) fail("duplicate " + key + " " + id);
        seen.add(key + ":" + id);
      }
      if (
        profile.schemaVersion !== 1 ||
        profile.simulator.name !== "ngspice" ||
        profile.browser.platform !== "emscripten/wasm32"
      )
        fail("unsupported Profile contract");
      if (profile.models.libraryId !== p.libraryId)
        fail("Profile libraryId differs");
      if (
        p.evidence.model !== profile.browser.models.contentSha256 ||
        p.evidence.simulator !== profile.browser.simulator.binarySha256 ||
        p.evidence.startup !== profile.startup.contentSha256
      )
        fail("stale evidence for model, simulator or startup");
      const { devices, sections, analyses } = profile.qualifiedScope;
      if (
        !sections.length ||
        new Set(sections).size !== sections.length ||
        JSON.stringify(sections) !==
          JSON.stringify(profile.models.library.sections)
      )
        fail("missing, duplicate or inconsistent ordered sections");
      for (const { cells } of profile.cellLibraries) {
        if (seen.has("libraryId:" + cells))
          fail("duplicate cell libraryId " + cells);
        seen.add("libraryId:" + cells);
      }
      verifyAssets(p, profile, fail, assetRoot);
      const masters = new Set(devices.map((name) => name.toLowerCase()));
      if (masters.size !== devices.length) fail("duplicate Profile master");
      for (const ref of profile.browser.references) {
        if (
          !masters.has(ref.master.toLowerCase()) ||
          !ref.corners.length ||
          ref.corners.some((c) => !sections.includes(c)) ||
          !ref.analyses.length ||
          ref.analyses.some((a) => !analyses.includes(a)) ||
          !ref.conditions ||
          !ref.tolerance ||
          !existsSync(join(evidence, ref.fixture))
        )
          fail("invalid numerical reference for " + ref.master);
      }
      const current = referenceDigest(p, profile, evidence);
      if (current !== p.evidence.references)
        fail("stale reference digest, observed " + current);
      return {
        ...p,
        profileId: profile.id,
        masters: devices,
        cells: profile.cellLibraries.map((c) => c.cells),
      };
    })
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id, "en"));
}

export function readProcessPackages(assetRoot = processInstallRoot) {
  const packageRoot = join(assetRoot, "devices");
  return readdirSync(packageRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const value = read(join(packageRoot, d.name, "manifest.json"));
      if (value.id !== d.name) throw Error(d.name + ": mismatched package id");
      return value;
    });
}

// A valid process ID can be a reserved word in a module.
export function catalogModule(name, packs, specifier, expectedType) {
  const imports = packs.map(
    (p) => "import pkg_" + p.id + " from " + specifier(p) + ";",
  );
  const entries = packs.map(
    ({ id }) =>
      id +
      ": pkg_" +
      id +
      (expectedType ? " as unknown as " + expectedType : ""),
  );

  return [
    ...imports,
    "export const " + name + " = {" + entries.join(",") + "} as const;",
  ].join("\n");
}

export function validateProcessInstallation(assetRoot = processInstallRoot) {
  const packages = validateProcessPackages(
    readProcessPackages(assetRoot),
    read,
    assetRoot,
  );
  for (const pkg of packages) validateInstalledInterfaces(pkg, assetRoot);
  return packages;
}

export async function generateProcessCatalog(check) {
  const manifests = validateProcessInstallation();
  const pins = read(join(processInstallRoot, "releases.json"));
  const locked = read(join(root, "config/pdk-lock.json")).packages;
  if (JSON.stringify(locked) !== JSON.stringify(pins))
    throw Error(
      "Installed PDK releases differ from the lock. Run pnpm pdk:sync.",
    );
  const packs = manifests.map((pkg) => {
    const pin = pins.find((entry) => entry.id === pkg.id);
    if (!pin) throw Error("Missing verified release for " + pkg.id);
    return { ...pkg, packageVersion: pin.version, packageSha256: pin.sha256 };
  });

  const schemaPath = join(root, "config/pdk-contract-v1.schema.json");
  const schema = processPackageSchemas();
  if (check) {
    if (JSON.stringify(read(schemaPath)) !== JSON.stringify(schema))
      throw Error("Stale process package schema. Run pnpm pdk:generate.");
  } else {
    writeFileSync(
      schemaPath,
      await format(JSON.stringify(schema), { parser: "json" }),
    );
  }
  const emit = async (file, source) => {
    const path = join(root, file);
    const formatted = await format(
      "// Generated by pnpm pdk:generate from process package manifests.\n" +
        source,
      { parser: "typescript" },
    );
    if (!check) writeFileSync(path, formatted);
    else if (readFileSync(path, "utf8").replaceAll("\r\n", "\n") !== formatted)
      throw Error("Stale " + file + ". Run pnpm pdk:generate.");
  };
  await emit(
    "packages/model/src/schema/process-catalog.generated.ts",
    "export const PROCESS_PACKAGES = " + JSON.stringify(packs) + " as const;",
  );

  await emit(
    "packages/devices/src/processes/catalog.generated.ts",
    'import type { ProcessDevices } from "./registry.js";\n' +
      catalogModule(
        "devicePackages",
        packs,
        ({ id }) =>
          JSON.stringify("./installed/devices/" + id + "/devices.json") +
          ' with {type:"json"}',
        "ProcessDevices",
      ),
  );
  const installedAssets =
    "../../../../../../packages/devices/src/processes/installed/";
  const patterns = packs
    .filter((p) => p.engine === "builtin")
    .map((p) => installedAssets + "models/" + p.directory + "/*.spice");
  await emit(
    "apps/editor/src/features/simulation/browser-ngspice/models.generated.ts",
    "export const modelUrls = import.meta.glob<string>(" +
      JSON.stringify(patterns) +
      ', {query:"?url&no-inline",import:"default",eager:true});',
  );
  await emit(
    "apps/editor/src/features/simulation/browser-ngspice/profiles.generated.ts",
    catalogModule(
      "browserProfiles",
      packs,
      ({ profile }) =>
        '"' + installedAssets + "profiles/" + profile + '" with {type:"json"}',
    ),
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await generateProcessCatalog(process.argv.includes("--check"));
