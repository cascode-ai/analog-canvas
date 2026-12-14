import { readFileSync, readdirSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { profileCallAlias, reviewedExternalDeviceBindings } from "@icm/devices";
import { inspectSimulationSourceGraph } from "@icm/netlist";
import { canonicalSpiceNumber, parseSpiceSource } from "@icm/spice";

import { PROCESS_PACKAGES } from "@icm/model";

const repository = join(import.meta.dirname, "../../..");
const browser = "packages/devices/src/processes/installed/models";

function topLevelDiode(statement, includeDiodes) {
  return (
    includeDiodes &&
    statement.kind === "model" &&
    statement.modelType.toLowerCase() === "d"
  );
}

function nativeLibrary(
  root,
  profile,
  includeDiodes,
  directory = basename(root),
  inspectInternals = false,
) {
  const declarations = new Map();
  const internal = [];
  const files = [];
  const paths = new Set(
    readdirSync(root, { recursive: true }).map((name) =>
      name.replaceAll("\\", "/"),
    ),
  );
  for (const path of [...paths].sort()) {
    if (
      !/\.(spice|lib)$/i.test(path) ||
      profile.cellLibraries.some(
        (library) => posix.basename(library.library.runtimePath) === path,
      ) ||
      path === "test.spice"
    )
      continue;
    const source = {
      id: path,
      path,
      hash: "",
      encoding: "utf-8",
      text: readFileSync(join(root, path), "utf8"),
    };
    const { statements } = parseSpiceSource(source, { titleLine: false });
    const structure = [];
    let depth = 0;
    let parameters;
    for (const s of statements) {
      if (
        inspectInternals &&
        ((s.kind === "subckt_start" && depth > 0) ||
          (s.kind === "model" &&
            (depth > 0 || !topLevelDiode(s, includeDiodes))))
      ) {
        internal.push({
          name: s.name,
          path,
          line: s.sourceRef.start.line,
          kind: depth > 0 ? "scoped" : /\.\d+$/u.test(s.name) ? "bin" : "model",
        });
      }
      if (s.kind === "subckt_start" && depth === 0) {
        const key = s.name.toLowerCase();
        const entries = declarations.get(key) ?? [];
        parameters = [];
        entries.push({
          parameters,
          master: s.name,
          ports: s.ports,
          invocation: "external-subcircuit",
          path,
          line: s.sourceRef.start.line,
        });
        declarations.set(key, entries);
      }
      if (depth === 0 && topLevelDiode(s, includeDiodes)) {
        const key = s.name.toLowerCase();
        const entries = declarations.get(key) ?? [];
        entries.push({
          parameters: [],
          master: s.name,
          ports: ["A", "K"],
          path,
          line: s.sourceRef.start.line,
          invocation: "external-model",
        });
        declarations.set(key, entries);
        // Only the declaration is needed to trace section reachability.
        structure.push(".model " + s.name + " d");
      }
      if (
        (s.kind === "subckt_start" && depth === 0) ||
        (s.kind === "parameter" && depth === 1)
      ) {
        for (const p of s.parameters) {
          parameters.push({
            name: p.name,
            statement: s.kind === "subckt_start" ? ".subckt" : ".param",
            source: `${path}:${p.sourceRef.start.line}`,
            rawValue: p.rawText,
          });
        }
      }
      if (s.kind === "subckt_end") depth--;
      if (
        depth === 0 &&
        ["subckt_start", "subckt_end", "include", "library"].includes(s.kind)
      )
        structure.push(s.rawText);
      if (s.kind === "subckt_start") depth++;
    }
    // The SG13G2 startup's sourcepath includes models/. Both pinned bundles
    // resolve their library loads by unambiguous basename.
    files.push({ path: basename(path), text: structure.join("\n") });
  }
  const entry = "coverage.cir";
  const sections = profile.models.library.sections;
  const loaded = new Map();
  for (const section of sections) {
    const wrapper = {
      path: entry,
      text: `* Native library\n.lib "${posix.basename(profile.models.library.runtimePath)}" ${section}\n.end\n`,
    };
    const graph = inspectSimulationSourceGraph({
      entry,
      files: [...files, wrapper],
      dependencies: [],
      circuitBindings: [],
    });
    const errors = graph.diagnostics.filter((d) => d.severity === "error");
    if (errors.length)
      throw new Error(
        `Cannot resolve ${profile.id}/${section}: ${JSON.stringify(errors)}`,
      );
    let depth = 0;
    for (const { statement } of graph.statements) {
      if (statement.kind === "subckt_end") depth--;
      const topLevelWrapper = statement.kind === "subckt_start" && depth === 0;
      if (statement.kind === "subckt_start") depth++;
      if (
        !topLevelWrapper &&
        !(depth === 0 && topLevelDiode(statement, includeDiodes))
      )
        continue;
      const key = statement.name.toLowerCase();
      const reachable = loaded.get(key) ?? new Set();
      reachable.add(section);
      loaded.set(key, reachable);
    }
  }
  const modules = new Set();
  if (profile.models.requiredOsdi || profile.models.availability?.deviceOsdi) {
    const startup = readFileSync(join(root, `${directory}.spiceinit`), "utf8");
    for (const [, path] of startup.matchAll(/^\s*osdi\s+(\S+)/gim)) {
      const relative = posix.relative(profile.browser.models.root, path);
      if (paths.has(relative)) modules.add(relative);
    }
  }
  return { declarations, internal, loaded, modules, section: sections[0] };
}

// A body parameter is evidence of a definition, not proof that a caller can
// override it. Only claim a reviewed literal default when the card agrees.
function parameterEvidence(parameter, sources, profileId, nativeSource) {
  const callName =
    profileCallAlias(parameter, profileId)?.name ?? parameter.name;
  const declarations = sources.flatMap((s) =>
    s.parameters.filter((p) => p.name.toLowerCase() === callName.toLowerCase()),
  );
  const target = parameter.targetDefaultValue;
  const literal = target === undefined ? null : canonicalSpiceNumber(target);
  const verified =
    nativeSource &&
    literal !== null &&
    declarations.length > 0 &&
    declarations.every((p) => canonicalSpiceNumber(p.rawValue) === literal);
  return {
    ...(callName === parameter.name ? {} : { callName }),
    declarations,
    ...(target === undefined
      ? {}
      : verified
        ? { nativeDefault: target }
        : { registeredTargetDefault: target }),
  };
}

function bindingCoverage(binding, sources, profileId) {
  const matches = sources.every(
    ({ ports, invocation }) =>
      invocation === binding.invocationKind &&
      ports.length === binding.terminals.length &&
      ports.every((port, index) => {
        const terminal = binding.terminals[index];
        return (
          port.toLowerCase() ===
          (terminal.nativeName ?? terminal.targetName).toLowerCase()
        );
      }),
  );
  const aliases = binding.terminals.some((t) => t.nativeName);
  return {
    id: binding.id,
    legacy: binding.legacy ?? false,
    symbol: binding.symbolId,
    invocation: binding.invocationKind,
    terminals: binding.terminals.map((t, index) => ({
      native: sources[0]?.ports[index] ?? null,
      target: t.targetName,
      pin: t.pinName,
      interaction: t.interaction,
    })),
    interface: sources.length
      ? matches
        ? aliases
          ? "aliases"
          : "matches"
        : "differs"
      : "unverified",
    parameterSource: binding.nativeSource ?? null,
    parameters: binding.parameters.map((p) => ({
      name: p.name,
      ...parameterEvidence(p, sources, profileId, binding.nativeSource),
      projectUnit: p.unitHint || "1",
      callUnit: p.targetUnit === "micrometre" ? "µm" : p.unitHint || "1",
      requiredInEditor: p.required,
      meaning: p.help,
      ...(p.defaultValue === undefined
        ? {}
        : { placementDefault: p.defaultValue }),
      ...(p.numericLimits ? { literalLimits: p.numericLimits } : {}),
      ...(p.alsoParallelM ? { alsoEmits: "m" } : {}),
    })),
    ...(binding.fixedParameters
      ? { fixedParameters: binding.fixedParameters }
      : {}),
    ...(binding.sizeLimits ? { sizeLimitsMetres: binding.sizeLimits } : {}),
    ...(binding.modelledSizes
      ? { modelledSizesMetres: binding.modelledSizes }
      : {}),
  };
}

/** Discover a source package using the same parser and section resolver as shipped coverage. */
export function inspectSourceProcess(source) {
  const read = (name) => JSON.parse(readFileSync(join(source, name), "utf8"));
  const profile = read("profile.json");
  const manifest = read("manifest.json");
  const devices = read("devices.json").devices;
  const discovered = nativeLibrary(
    join(source, "models"),
    profile,
    true,
    manifest.directory,
    true,
  );
  const publicNames = new Set(
    devices
      .filter((device) => !device.legacy)
      .map(({ masterName }) => masterName.toLowerCase()),
  );
  const aliases = devices
    .filter(({ legacy }) => legacy)
    .map(({ id, masterName }) => ({ id, masterName }));
  return {
    sections: profile.models.library.sections,
    aliases,
    internal: discovered.internal,
    unresolvedBindings: devices
      .filter(
        ({ masterName }) =>
          !discovered.declarations.has(masterName.toLowerCase()),
      )
      .map(({ masterName }) => masterName),
    masters: [...discovered.declarations].map(([name, declarations]) => ({
      name,
      declarations,
      status: publicNames.has(name) ? "registered" : "review-required",
      sections: [...(discovered.loaded.get(name) ?? [])],
    })),
  };
}

/** Primitive wrappers and registered native model types, excluding scoped helpers. */
export function pdkDeviceCoverage() {
  const archive = "fixtures/simulation-acceptance";
  const fixtures = readdirSync(
    join(
      repository,
      "packages/devices/src/processes/installed/qualification",
      archive,
    ),
  )
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({
      path: `${archive}/${name}`,
      data: JSON.parse(
        readFileSync(
          join(
            repository,
            "packages/devices/src/processes/installed/qualification",
            archive,
            name,
          ),
          "utf8",
        ),
      ),
    }));
  return PROCESS_PACKAGES.flatMap(({ profile: file, directory }) => {
    const profile = JSON.parse(
      readFileSync(
        join(
          repository,
          "packages/devices/src/processes/installed/profiles",
          file,
        ),
        "utf8",
      ),
    );
    const { libraryId } = profile.models;
    const bindings = reviewedExternalDeviceBindings.filter(
      (b) => b.libraryId === libraryId,
    );
    const { declarations, loaded, section, modules } = nativeLibrary(
      join(repository, browser, directory),
      profile,
      bindings.some(
        (b) =>
          b.invocationKind === "external-model" && b.deviceClass === "diode",
      ),
    );
    const masters = new Set([
      ...declarations.keys(),
      ...bindings.map((b) => b.masterName.toLowerCase()),
      ...profile.qualifiedScope.devices.map((n) => n.toLowerCase()),
    ]);
    return [...masters].sort().map((key) => {
      const found = bindings.filter((b) => b.masterName.toLowerCase() === key);
      const sources = declarations.get(key) ?? [];
      return {
        master: found[0]?.masterName ?? sources[0]?.master ?? key,
        libraryId,
        dependency: {
          profileId: profile.id,
          id: profile.models.id,
          sha256: profile.models.contentSha256,
          browserModelSha256: profile.browser.models.contentSha256,
          simulator: profile.simulator.version,
          platform: profile.browser.platform,
          binarySha256: profile.browser.simulator.binarySha256,
        },
        implementation: sources.map(
          (s) => `${browser}/${directory}/${s.path}:${s.line}`,
        ),
        nativeTerminals: sources[0]?.ports,
        loadedAtDefaultCorner: loaded.get(key)?.has(section) ? section : null,
        loadedSections: [...(loaded.get(key) ?? [])],
        missingOsdi: [
          ...(profile.models.requiredOsdi ?? []),
          ...(profile.models.availability?.deviceOsdi?.[key] ?? []),
        ].filter((path) => !modules.has(path)),
        bindings: found.map((b) => bindingCoverage(b, sources, profile.id)),
        profileListsMaster: profile.qualifiedScope.devices.some(
          (n) => n.toLowerCase() === key,
        ),
        measurements: (profile.browser.references ?? []).filter(
          (ref) => ref.master.toLowerCase() === key,
        ),
        archivedFixtures: fixtures
          .filter(
            ({ data }) =>
              data.profileId === profile.id &&
              data.devices?.some((n) => n.toLowerCase() === key),
          )
          .map(({ path, data }) => ({
            fixture: path,
            executor: (data.evidence ?? data.cornerEvidence)?.executor,
            platform: profile.platform,
            circuitMasters: data.devices,
            circuitAnalyses: data.analyses,
            ...(data.modelLibrary.section
              ? { experimentSection: data.modelLibrary.section }
              : {}),
            cornerObservables: Object.fromEntries(
              Object.entries(data.expectedCorners).map(([corner, values]) => [
                corner,
                Object.keys(values),
              ]),
            ),
          })),
      };
    });
  });
}

if (import.meta.main) {
  const requested = process.argv
    .slice(2)
    .filter((arg) => arg !== "--")
    .map((name) => name.toLowerCase());
  const rows = pdkDeviceCoverage().filter(
    (row) => !requested.length || requested.includes(row.master.toLowerCase()),
  );
  process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
  if (
    requested.some((name) => !rows.some((r) => r.master.toLowerCase() === name))
  )
    process.exitCode = 1;
}
