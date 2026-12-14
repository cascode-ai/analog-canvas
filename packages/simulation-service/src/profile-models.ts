import { PROCESS_PACKAGES } from "@icm/model";
import type {
  CircuitProject,
  ProjectSimulationFolder,
  SourceSpan,
} from "@icm/model";
import {
  profileCallAlias,
  sky130ChannelConflict,
  resolveReviewedLibraryInterface,
  reviewedExternalBindingForMaster,
  standardCellBindingForMaster,
} from "@icm/devices";
import {
  locateSimulationText,
  type NgspiceSourceSimulationCompilation,
  type SimulationSourceGraph,
} from "@icm/netlist";
import type { Capabilities } from "./contract.js";
import { resolveNgspiceMasters } from "./ngspice-master-resolution.js";

type Compilation = Extract<NgspiceSourceSimulationCompilation, { ok: true }>;
type Card = { path: string; statement: { sourceRef: SourceSpan } };
type Profile = Capabilities["profiles"][number];

export interface DeviceImplementation {
  master: string;
  libraryId?: string;
  packageId?: string;
  source: "profile" | "project" | "experiment";
  participation?: "inactive" | "conditional";
}

/** The call site in the circuit or source that owns it, before Profile loads change offsets. */
function sourceLocations(project: CircuitProject, compiled: Compilation) {
  const maps = new Map(compiled.sourceMaps.map((map) => [map.path, map]));
  const authors = new Map(
    compiled.authoredFiles.map((file) => [file.path, file.text]),
  );
  const sources = new Map(
    project.modelSources?.map((source) => [source.id, source]),
  );
  return ({ path, statement }: Card) => {
    const span = statement.sourceRef;
    const map = maps.get(path);
    const origin = map && locateSimulationText(map, span.start.offset);
    if (!origin || origin.kind === "generated")
      return { path, sourceRef: span };
    const model =
      origin.kind === "model-source" ? sources.get(origin.sourceId) : undefined;
    const text = model
      ? model.files.find((f) => f.path === origin.path)?.text
      : authors.get(origin.path);
    if (text === undefined) return { path, sourceRef: span };
    const point = (offset: number) => {
      const lines = text.slice(0, offset).split("\n");
      return {
        offset,
        line: lines.length,
        column: (lines.at(-1)?.length ?? 0) + 1,
      };
    };
    const start = origin.startOffset;
    const length =
      origin.kind === "model-source" && origin.derived
        ? (origin.sourceLength ?? 0)
        : span.end.offset - span.start.offset;
    return {
      path: origin.path,
      sourceRef: {
        fileId: origin.path,
        start: point(start),
        end: point(Math.min(start + length, text.length)),
      },
      ...(model
        ? { modelSource: { sourceId: model.id, revision: model.revision } }
        : {}),
    };
  };
}

// Only a known incompatible native family is grounds for refusal. An
// extension model name is resolved by the executor that provides it.
const nativeModelFamily: Readonly<Record<string, string>> = {
  d: "diode",
  npn: "bjt",
  pnp: "bjt",
  nmos: "mosfet",
  pmos: "mosfet",
  vdmos: "mosfet",
  njf: "jfet",
  pjf: "jfet",
  nmf: "mesfet",
  pmf: "mesfet",
  sw: "switch",
  csw: "current-switch",
  r: "resistor",
  c: "capacitor",
  l: "inductor",
  urc: "uniform-rc-line",
  ltra: "lossy-transmission-line",
};

export function resolveProfileModels(
  project: CircuitProject,
  compiled: Compilation,
  graph: SimulationSourceGraph,
  profile: Profile,
  dependencies: ProjectSimulationFolder["input"]["dependencies"],
) {
  const originalLocation = sourceLocations(project, compiled);
  const locations = new Map<Card, ReturnType<typeof originalLocation>>();
  const locate = (card: Card) => {
    const cached = locations.get(card);
    if (cached) return cached;
    const location = originalLocation(card);
    locations.set(card, location);
    return location;
  };
  const { calls, diagnostics, globalSubcircuits } = resolveNgspiceMasters(
    graph,
    locate,
  );
  const supported = new Set(profile.devices?.map((name) => name.toLowerCase()));
  const definitions = new Map(
    project.externalSubcircuitDefinitions.map((d) => [d.id, d]),
  );
  const instances = new Map(
    project.documents.map((doc) => [
      doc.id,
      new Map(doc.instances.map((i) => [i.id, i])),
    ]),
  );
  const printed = new Map(
    compiled.generated.map((file) => [
      file.path,
      new Map(file.instances.map((i) => [i.startOffset, i])),
    ]),
  );
  const devices: DeviceImplementation[] = [];
  const warnings: string[] = [];
  const cellLibraries = new Set<string>();
  let needsModels = false;
  const runtime = profile.modelRuntime;
  const osdi = runtime?.osdi;
  const missingOsdi =
    osdi?.required.filter((path) => !osdi.available.includes(path)) ?? [];
  const osdiMessage = `Profile ${profile.id} startup requires missing OSDI modules ${missingOsdi.join(", ")}.`;
  for (const call of calls) {
    const { statement, local } = call;
    const master = statement.master;
    if (!master) continue;
    const participation =
      call.participation === "active" ? undefined : call.participation;
    const address = printed
      .get(call.path)
      ?.get(statement.sourceRef.start.offset);
    const binding =
      address &&
      instances.get(address.documentId)?.get(address.instanceId)?.netlist
        ?.binding;
    const definition =
      binding?.kind === "external-subcircuit"
        ? definitions.get(binding.definitionId)
        : undefined;
    const fail = (code: string, message: string, card: Card = call) =>
      diagnostics.push({
        code,
        message,
        severity: "error",
        ...locate(card),
        ...(address
          ? {
              primary: {
                kind: "instance",
                objectId: address.instanceId,
                documentId: address.documentId,
                hierarchyPath: [],
              },
            }
          : {}),
      });
    if (local) {
      if (local.statement.kind === "model") {
        const type = local.statement.modelType.toLowerCase();
        if (
          call.alternatives.every((d) => {
            if (d.statement.kind !== "model") return false;
            const family =
              nativeModelFamily[d.statement.modelType.toLowerCase()];
            return family !== undefined && family !== statement.family;
          })
        )
          fail(
            "MODEL_CALL_INTERFACE_MISMATCH",
            statement.name +
              " (" +
              statement.family +
              ") cannot use " +
              master +
              ", declared as " +
              type +
              ".",
          );
      }
      if (
        local.statement.kind === "subckt_start" &&
        local.statement.ports.length !== statement.nodes.length
      ) {
        fail(
          "MODEL_CALL_INTERFACE_MISMATCH",
          statement.name +
            " calls " +
            master +
            " with " +
            statement.nodes.length +
            " terminals; its declaration requires " +
            local.statement.ports.length +
            ".",
        );
      }
      if (definition && local.statement.kind === "subckt_start") {
        const pins = definition.terminals.map((t) => t.name);
        const selected =
          !definition.implementation &&
          resolveReviewedLibraryInterface(definition.name, pins);
        const source = locate(local).modelSource;
        if (
          selected ||
          (definition.implementation?.kind === "source" &&
            definition.implementation.sourceId !== source?.sourceId) ||
          pins.join(" ").toLowerCase() !==
            local.statement.ports.join(" ").toLowerCase()
        )
          fail(
            "MODEL_SOURCE_NAME_CONFLICT",
            `${statement.name} selects ${selected ? selected.libraryId + "/" : ""}${definition.name}; the visible .subckt conflicts with that binding.`,
            local,
          );
      }
      const source = locate(local).modelSource;
      devices.push({
        master,
        source: source || printed.has(local.path) ? "project" : "experiment",
        ...(participation ? { participation } : {}),
      });
      continue;
    }
    const cell = standardCellBindingForMaster(master);
    const reviewed = cell ?? reviewedExternalBindingForMaster(master);
    const primitive = reviewed?.invocationKind === "external-model";
    const family = primitive ? reviewed.deviceClass : "subcircuit";
    if (
      reviewed &&
      (statement.family !== family ||
        statement.nodes.length !== reviewed.terminals.length)
    ) {
      fail(
        "MODEL_CALL_INTERFACE_MISMATCH",
        `${statement.name} calls ${master}, which requires ${primitive ? "a D" : "an X"} call with terminals ${reviewed.terminals.map((t) => t.targetName).join(" ")}.`,
      );
      continue;
    }
    if (cell) {
      const library = profile.cellLibraries?.find(
        (l) => l.cells === cell.libraryId,
      );
      if (!library)
        fail(
          "STANDARD_CELL_LIBRARY_UNAVAILABLE",
          `${master} is a ${cell.libraryId} cell, and ${cell.libraryId} is not offered by the selected Profile's simulator now. Select a Profile that offers this cell library, or provide a Project model source.`,
        );
      else if (
        library.masters &&
        !library.masters.some(
          (name) => name.toLowerCase() === master.toLowerCase(),
        )
      )
        fail(
          "STANDARD_CELL_UNSUPPORTED",
          `${master} is outside the qualified ${cell.libraryId} cells offered by this Profile.`,
        );
      cellLibraries.add(cell.libraryId);
    } else {
      const key = master.toLowerCase();
      const availability = runtime?.availability;
      if (availability?.missingWrappers?.includes(key)) {
        fail(
          "MODEL_WRAPPER_MISSING",
          `${statement.name} requires ${master}. Profile ${profile.id} ships no such wrapper. Supply a Project model or select another model.`,
        );
        continue;
      }
      if (availability?.outsideSections?.includes(key)) {
        fail(
          "MODEL_WRAPPER_UNREACHABLE",
          `${statement.name} calls ${master}. No library section offered by Profile ${profile.id} loads this wrapper. Supply a Project model or select another Profile.`,
        );
        continue;
      }
      const modules = availability?.deviceOsdi;
      const required =
        modules && Object.hasOwn(modules, key) ? modules[key] : undefined;
      const missing = required?.filter(
        (path) => !osdi?.available.includes(path),
      );
      if (missing?.length) {
        fail(
          "SIMULATION_OSDI_UNAVAILABLE",
          `${statement.name} (${master}) requires ${missing.join(", ")}, unavailable on Profile ${profile.id}. Use an executor with the required OSDI modules.`,
        );
        continue;
      }
      const advertised = supported.has(key);
      // Older SKY130 executors advertised one primitive library without a master inventory.
      const legacy =
        !profile.devices &&
        legacyLibrary(reviewed?.libraryId) &&
        !locate(call).modelSource;
      if (
        (!advertised && !legacy) ||
        (reviewed &&
          profile.modelRuntime &&
          reviewed.libraryId !== profile.modelRuntime.libraryId &&
          !profile.dependencies?.some(
            (d) => d.libraryId === reviewed.libraryId,
          ))
      ) {
        const unavailable =
          reviewed ||
          PROCESS_PACKAGES.some((pkg) =>
            pkg.masterPrefixes.some((prefix) => key.startsWith(prefix)),
          );
        fail(
          unavailable
            ? "MODEL_SOURCE_PROFILE_CONFLICT"
            : "MODEL_IMPLEMENTATION_MISSING",
          unavailable
            ? `${statement.name} requires ${master}, which Profile ${profile.id} does not provide.`
            : `${statement.name} calls ${master}, which has no visible implementation in this source or Profile.`,
        );
        continue;
      }
    }
    const conflict =
      reviewed && sky130ChannelConflict(reviewed, statement.parameters);
    if (conflict) {
      fail(
        "MODEL_CALL_PARAMETER_CONFLICT",
        statement.name + " (" + master + "): " + conflict,
      );
      continue;
    }
    const unsupported = statement.parameters.filter((p) =>
      reviewed?.unsupportedArguments?.includes(p.name.toLowerCase()),
    );
    if (unsupported.length) {
      fail(
        "MODEL_CALL_PARAMETER_CONFLICT",
        `${statement.name} (${master}) does not accept ${unsupported.map((p) => p.name).join(", ")}. Remove these arguments or select a compatible wrapper.`,
      );
      continue;
    }
    // Experiment and model-source text stays author-owned. After resolving
    // local declarations, flag a keyword from a different wrapper version.
    for (const parameter of reviewed?.parameters ?? []) {
      const alias = profileCallAlias(parameter, profile.id);
      if (!alias) continue;
      const supplies = (name: string) =>
        statement.parameters.some((p) => p.name.toLowerCase() === name);
      if (!supplies(parameter.name)) continue;
      if (supplies(alias.name)) {
        fail(
          "MODEL_CALL_PARAMETER_CONFLICT",
          `${statement.name} supplies both ${parameter.name} and ${alias.name}. Keep ${alias.name} for this wrapper and use m for parallel copies.`,
        );
      } else if (participation !== "inactive") {
        warnings.push(
          `${call.path} ${statement.name} (${master}) uses ${parameter.name}. This Profile's wrapper reads ${alias.name} for mismatch and m for parallel copies. The authored call is unchanged.`,
        );
      }
    }
    needsModels = true;
    if (
      runtime &&
      !profile.dependencies?.some((dep) => dep.id === runtime.dependencyId)
    )
      fail(
        "SIMULATION_DEPENDENCY_UNAVAILABLE",
        statement.name +
          " (" +
          master +
          ") requires model package " +
          runtime.dependencyId +
          " on this executor.",
      );
    if (missingOsdi.length)
      fail(
        "SIMULATION_OSDI_UNAVAILABLE",
        `${statement.name} (${master}): ${osdiMessage}`,
      );
    const libraryId = reviewed?.libraryId ?? profile.modelRuntime?.libraryId;
    const packageId = cell
      ? profile.cellLibraries?.find((lib) => lib.cells === libraryId)?.id
      : (profile.dependencies?.find(
          (dep) => dep.libraryId === libraryId && libraryId !== undefined,
        )?.id ?? profile.modelRuntime?.dependencyId);
    devices.push({
      master,
      source: "profile",
      ...(participation ? { participation } : {}),
      ...(libraryId ? { libraryId } : {}),
      ...(packageId ? { packageId } : {}),
    });
  }
  if (missingOsdi.length && !needsModels)
    diagnostics.push({
      code: "SIMULATION_OSDI_UNAVAILABLE",
      severity: "error",
      message: osdiMessage,
    });
  const mountedIds = new Set(
    dependencies
      .filter((dep) =>
        graph.includes.some((load) => load.target === dep.mountPath),
      )
      .map((dep) => dep.id),
  );
  const loadedModelLibraries = (profile.dependencies ?? []).filter(
    (lib) =>
      mountedIds.has(lib.id) ||
      (needsModels &&
        (profile.dependencies?.length === 1 ||
          devices.some((device) => device.packageId === lib.id))),
  );
  for (const declaration of globalSubcircuits) {
    const master = declaration.statement.name;
    const library = standardCellBindingForMaster(master)?.libraryId;
    const cellLoaded =
      library &&
      (cellLibraries.has(library) ||
        profile.cellLibraries?.some(
          (lib) => lib.cells === library && mountedIds.has(lib.id),
        ));
    const reviewedBinding = reviewedExternalBindingForMaster(master);
    if (reviewedBinding?.invocationKind === "external-model") continue;
    const reviewed = reviewedBinding?.libraryId;
    const inModels =
      (supported.has(master.toLowerCase()) ||
        (!profile.devices && legacyLibrary(reviewed))) &&
      loadedModelLibraries.some(
        (lib) => !lib.libraryId || !reviewed || lib.libraryId === reviewed,
      );
    if (inModels || cellLoaded)
      diagnostics.push({
        code: "MODEL_SOURCE_NAME_CONFLICT",
        severity: "error",
        ...locate(declaration),
        message:
          "The global declaration of " +
          master +
          " conflicts with the same master in a loaded Profile library.",
      });
  }
  return { devices, cellLibraries, needsModels, diagnostics, warnings };
}

function legacyLibrary(id: string | undefined) {
  return PROCESS_PACKAGES.some(
    (p) => p.libraryId === id && "legacyUnlisted" in p && p.legacyUnlisted,
  );
}
