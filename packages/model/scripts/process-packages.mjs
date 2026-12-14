import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { posix } from "node:path";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { format } from "prettier";

const root = resolve(import.meta.dirname, "../../..");
const packageRoot = join(root, "packages/devices/src/processes");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const slug = z.string().regex(/^[a-z][a-z0-9_]*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const manifest = z.strictObject({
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

function verifyAssets(pkg, profile, fail) {
  const browser = join(
    root,
    "apps/editor/src/features/simulation/browser-ngspice",
  );
  const folder = join(browser, pkg.directory);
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
  const entry = readFileSync(
    join(folder, posix.basename(profile.models.library.runtimePath)),
    "utf8",
  );
  const sections = new Set(
    [...entry.matchAll(/^\s*\.lib[ \t]+([a-z0-9_-]+)[ \t]*\r?$/gimu)].map(
      (m) => m[1],
    ),
  );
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
    const file = join(
      osdi ? folder : join(root, "containers/ngspice/cells"),
      name,
    );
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

export function referenceDigest(pkg, profile) {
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
    const bytes = readFileSync(join(root, path));
    hash
      .update(JSON.stringify(path) + "\0" + bytes.length + "\0")
      .update(bytes);
  }
  return hash.digest("hex");
}

export function validateProcessPackages(values, readProfile = read) {
  const seen = new Set(["id:abstract", "id:custom", "id:ics55", "id:gpdk045"]);
  return values
    .map((value) => {
      const result = manifest.safeParse(value);
      if (!result.success)
        throw Error(String(value.id) + ": " + result.error.message);
      const p = result.data;
      const profile = readProfile(join(root, "containers/ngspice", p.profile));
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
      verifyAssets(p, profile, fail);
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
          !existsSync(join(root, ref.fixture))
        )
          fail("invalid numerical reference for " + ref.master);
      }
      const current = referenceDigest(p, profile);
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

export function readProcessPackages() {
  return readdirSync(packageRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const value = read(join(packageRoot, d.name, "manifest.json"));
      if (value.id !== d.name) throw Error(d.name + ": mismatched package id");
      return value;
    });
}

// A valid process ID can be a reserved word in a module.
export function catalogModule(name, packs, specifier) {
  const imports = packs.map(
    (p) => "import pkg_" + p.id + " from " + specifier(p) + ";",
  );
  const entries = packs.map(({ id }) => id + ": pkg_" + id);
  return [
    ...imports,
    "export const " + name + " = {" + entries.join(",") + "} as const;",
  ].join("\n");
}

export async function generateProcessCatalog(check) {
  const packs = validateProcessPackages(readProcessPackages());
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
    catalogModule(
      "devicePackages",
      packs,
      ({ id }) => '"./' + id + '/devices.js"',
    ),
  );
  const patterns = packs
    .filter((p) => p.engine === "builtin")
    .map((p) => "./" + p.directory + "/*.spice");
  await emit(
    "apps/editor/src/features/simulation/browser-ngspice/models.generated.ts",
    "export const modelUrls = import.meta.glob<string>(" +
      JSON.stringify(patterns) +
      ', {query:"?url",import:"default",eager:true});',
  );
  await emit(
    "apps/editor/src/features/simulation/browser-ngspice/profiles.generated.ts",
    catalogModule(
      "browserProfiles",
      packs,
      ({ profile }) =>
        '"../../../../../../containers/ngspice/' +
        profile +
        '" with {type:"json"}',
    ),
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await generateProcessCatalog(process.argv.includes("--check"));
