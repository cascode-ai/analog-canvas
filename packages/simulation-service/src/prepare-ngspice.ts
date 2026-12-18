import type {
  CircuitProject,
  ProjectSimulationFolder,
  SimulationRunVariant,
} from "@icm/model";
import { experimentOptions } from "./experiment-options.js";
import { drawnFixture, prepareExperimentFiles } from "./canvas-experiment.js";
import { resolveProfileModels } from "./profile-models.js";
import { modelQualification } from "./model-qualification.js";
import {
  compileNgspiceSourceSimulation,
  ngspiceSignals as simulationSignals,
  inspectSimulationSourceGraph,
  insertSimulationText,
  locateSimulationText,
  replaceSimulationText,
  type SimulationSourceDiagnostic,
} from "@icm/netlist";
import { formatModelLibrarySelection } from "@icm/spice-run";
import { problem, type Capabilities } from "./contract.js";
import type { ExecutionInput } from "./executor.js";
import { sha256 } from "./content-digest.js";
import { sourceCompilationProblem } from "./source-compilation-problem.js";
import { netlistRunWarnings } from "./netlist-warnings.js";
import { sourceInputRevision } from "./input-identity.js";
import {
  literalSourceAnalyses,
  sourceOutputVolumeWarning,
} from "./source-analysis.js";
import { ngspicePreparationWarnings } from "./ngspice-advisories.js";

function librarySectionRange(
  text: string,
  startOffset: number,
  endOffset: number,
  section: string | undefined,
): { start: number; end: number } | null {
  const line = text.slice(startOffset, endOffset);
  const match =
    /^[ \t]*\.lib[ \t]+(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s\r\n]+)[ \t]+([^\s\r\n;]+)/iu.exec(
      line,
    );
  if (!match || match[1]!.toLowerCase() !== section?.toLowerCase()) return null;
  const start = startOffset + match[0].length - match[1]!.length;
  return { start, end: start + match[1]!.length };
}

/** Shared source adapter. No execution, Project mutation or private GUI deck path. */
export async function prepareNgspiceExecutionInput(
  project: CircuitProject,
  folder: ProjectSimulationFolder,
  caps: Capabilities,
  variant?: SimulationRunVariant,
) {
  const compilationProblem = (diagnostics: SimulationSourceDiagnostic[]) =>
    sourceCompilationProblem(diagnostics, folder, project);
  const compiled = compileNgspiceSourceSimulation(project, folder, variant);
  if (!compiled.ok) return compilationProblem(compiled.diagnostics);
  // Profile resolution belongs to the execution receipt, not authored input
  // identity. Keep compilation immutable so read compares the same inputs.
  const config = structuredClone(compiled.config);
  const profile = caps.profiles.find(
    (item) => item.id === config.environment.profileId,
  );
  if (!profile)
    return problem(
      "SIMULATION_PROFILE_UNKNOWN",
      "Select a Profile advertised by capabilities",
      "prepare",
    );
  if (
    config.environment.corner &&
    !profile.corners.includes(config.environment.corner)
  )
    return problem(
      "SIMULATION_CORNER_UNSUPPORTED",
      "The selected Profile does not support this corner",
      "prepare",
    );
  if (caps.rawfileCollection !== "declared-single-ascii")
    return problem(
      "SIMULATION_COLLECTION_UNAVAILABLE",
      "This executor does not yet support declared source output collection; editing and saving remain available",
      "prepare",
      "retry-after",
    );
  const dependencies = structuredClone(folder.input.dependencies);
  for (const model of compiled.modelDependencies ?? []) {
    const prior = dependencies.find(
      (d) => d.id === model.id || d.mountPath === model.mountPath,
    );
    if (prior && JSON.stringify(prior) !== JSON.stringify(model))
      return compilationProblem([
        {
          code: "MODEL_DEPENDENCY_CONFLICT",
          severity: "error",
          message: `Conflicting model dependency ${model.id}`,
          path: model.mountPath,
        },
      ]);
    if (compiled.files.some((f) => f.path === model.mountPath))
      return compilationProblem([
        {
          code: "MODEL_DEPENDENCY_CONFLICT",
          severity: "error",
          message: `Model dependency collides with authored file ${model.mountPath}`,
          path: model.mountPath,
        },
      ]);
    if (!prior) dependencies.push(structuredClone(model));
  }
  const available = new Map(
    (profile.dependencies ?? []).map((item) => [item.id, item.sha256]),
  );
  // A Profile's standard-cell libraries (#1596) are mountable dependencies
  // too, each declaring the library it defines and how a deck loads it.
  const cellLibraries = profile.cellLibraries ?? [];
  const unavailable = dependencies.filter(
    (item) =>
      available.get(item.id) !== item.sha256 &&
      !cellLibraries.some(
        (library) => library.id === item.id && library.sha256 === item.sha256,
      ),
  );
  if (unavailable.length)
    return compilationProblem(
      unavailable.map((item) => ({
        code: "SIMULATION_DEPENDENCY_UNAVAILABLE",
        severity: "error",
        message: `Dependency ${item.id} (${item.mountPath}) is not available in the selected Profile`,
        path: item.mountPath,
      })),
    );
  const { files, sourceMaps, nominal, diagnostics } = prepareExperimentFiles(
    project,
    folder.input,
    compiled,
  );
  if (diagnostics.some((d) => d.severity === "error"))
    return compilationProblem(diagnostics);
  const projectedGraph = () => {
    const graph = inspectSimulationSourceGraph({
      ...folder.input,
      files,
      dependencies,
      circuitBindings: [],
    });
    if (nominal)
      for (const load of graph.includes) {
        const section = load.section?.toLowerCase();
        if (section)
          load.section =
            profile.corners.find((c) => c.toLowerCase() === section) ?? section;
      }
    return graph;
  };
  const entryIndex = files.findIndex((file) => file.path === compiled.entry);
  /** A run-directory path no input or other mount takes, for a Profile library. */
  const freeMountPath = (stem: string, extension: string) => {
    const occupied = new Set([
      ...files.map((file) => file.path),
      ...dependencies.map((item) => item.mountPath),
      folder.input.configPath,
    ]);
    let mountPath = `${stem}${extension}`;
    for (
      let index = 1;
      occupied.has(mountPath) ||
      [...occupied].some((path) => path.startsWith(`${mountPath}/`));
      index++
    )
      mountPath = `${stem}-${index}${extension}`;
    return mountPath;
  };
  // Generated loads follow the entry's title line, in the order they are made.
  let generatedLoadsEnd: number | undefined;
  /** Loads a mounted Profile library from the entry; false when its path cannot be spelled. */
  const insertProfileLoad = (
    comment: string,
    mountPath: string,
    load: { directive: "include" } | { directive: "lib"; section: string },
  ) => {
    // Entry includes resolve relative to the entry's directory in ngspice 46.
    const path = "../".repeat(compiled.entry.split("/").length - 1) + mountPath;
    let directive: string;
    try {
      directive = formatModelLibrarySelection({ ...load, path });
    } catch {
      return false;
    }
    const current = files[entryIndex]!;
    const end = current.text.indexOf("\n");
    const at = generatedLoadsEnd ?? (end < 0 ? current.text.length : end + 1);
    const inserted =
      (generatedLoadsEnd === undefined && end < 0 ? "\n" : "") +
      `* ${comment}\n${directive}\n`;
    const mapped = insertSimulationText(
      { ...current, ...sourceMaps[entryIndex]! },
      at,
      inserted,
      { kind: "generated", purpose: "environment" },
    );
    files[entryIndex] = { path: mapped.path, text: mapped.text };
    sourceMaps[entryIndex] = { path: mapped.path, segments: mapped.segments };
    generatedLoadsEnd = at + inserted.length;
    return true;
  };
  for (const [index, model] of (
    nominal?.declared.environment.models ?? []
  ).entries()) {
    if (
      !available.has(model.id) ||
      !profile.corners.some(
        (c) => c.toLowerCase() === model.section.toLowerCase(),
      )
    ) {
      const field = "environment.models." + index + ".section";
      return compilationProblem([
        {
          code: "SIMULATION_MODEL_CORNER_CONFLICT",
          severity: "error",
          path: folder.input.configPath,
          field,
          message: `${folder.input.configPath}#${field} is unavailable for ${model.id} in Profile ${profile.id}. Select an advertised model and section.`,
        },
      ]);
    }
  }
  const initialGraph = projectedGraph();
  const models = resolveProfileModels(
    project,
    { ...compiled, sourceMaps },
    initialGraph,
    profile,
    dependencies,
  );
  if (models.diagnostics.length) return compilationProblem(models.diagnostics);
  // The environment include can move later .lib cards. V3 permits one load per mount.
  const originalLoadSpan = (load: (typeof initialGraph.includes)[number]) =>
    nominal
      ? (compiled.includes.find(
          (l) => l.path === load.path && l.target === load.target,
        )?.sourceRef ?? load.sourceRef)
      : load.sourceRef;
  const declaredProfileLibraries = dependencies.filter(
    (d) => available.get(d.id) === d.sha256,
  );
  const allLibrariesLoaded =
    declaredProfileLibraries.length > 0 &&
    declaredProfileLibraries.every((d) =>
      initialGraph.includes.some((load) => load.target === d.mountPath),
    );
  for (const dependency of declaredProfileLibraries) {
    const loads = initialGraph.includes.filter(
      (load) => load.target === dependency.mountPath,
    );
    const invalid = loads.filter(
      (load) =>
        load.section !== undefined && !profile.corners.includes(load.section),
    );
    if (invalid.length)
      return compilationProblem(
        invalid.map((load) => ({
          code: "SIMULATION_MODEL_CORNER_CONFLICT",
          severity: "error",
          message:
            "The selected Profile does not qualify this library section; edit the model reference.",
          path: load.path,
          sourceRef: originalLoadSpan(load),
        })),
      );
    if (new Set(loads.map((load) => load.section?.toLowerCase())).size > 1)
      return compilationProblem(
        loads.map((load) => ({
          code: "SIMULATION_MODEL_CORNER_CONFLICT",
          severity: "error",
          message:
            "The same library is loaded with conflicting sections; edit its references.",
          path: load.path,
          sourceRef: originalLoadSpan(load),
        })),
      );
  }
  const generatedPaths = new Set(compiled.generated.map((file) => file.path));
  const requestedCorner = variant?.environment?.corner;
  const offered = profile.dependencies ?? [];
  const required = new Set(
    models.devices
      .filter((d) => d.source === "profile")
      .map((d) => d.packageId),
  );
  // An executor with no per-package library identity must supply the explicit
  // model loads for a mixed design. Each declared mount keeps its own identity.
  const libraries = offered.filter(
    (lib) =>
      required.has(lib.id) ||
      declaredProfileLibraries.some((d) => d.id === lib.id) ||
      (offered.length === 1 &&
        (models.needsModels || requestedCorner !== undefined)),
  );
  if (
    models.needsModels &&
    (!libraries.length ||
      (offered.length > 1 &&
        required.has(undefined) &&
        (!allLibrariesLoaded || libraries.length !== offered.length)))
  )
    return problem(
      "SIMULATION_MODEL_LIBRARY_UNAVAILABLE",
      "Declare each model library this design needs by its Profile identity and digest.",
      "prepare",
    );
  if (requestedCorner !== undefined && !libraries.length)
    return problem(
      "SIMULATION_CORNER_TARGET_MISSING",
      "This run has no Profile model library to receive the requested corner",
      "prepare",
    );
  const selectedCorners = new Set<string>();
  for (const library of libraries) {
    const needsCanvasModels =
      models.needsModels && (offered.length === 1 || required.has(library.id));
    const requestedLibrary = nominal?.declared.environment.models?.some(
      (m) => m.id === library.id,
    );
    if (
      !needsCanvasModels &&
      !requestedLibrary &&
      requestedCorner === undefined
    )
      continue;
    let dependency = dependencies.find((item) => item.id === library.id);
    if (!dependency && needsCanvasModels) {
      dependency = {
        id: library.id,
        sha256: library.sha256,
        mountPath: freeMountPath("icm-models", ".lib"),
      };
      dependencies.push(dependency);
    }
    if (!dependency)
      return problem(
        "SIMULATION_CORNER_TARGET_MISSING",
        "This run has no declared Profile model library to receive the requested corner",
        "prepare",
      );
    const existingLoads = projectedGraph().includes.filter(
      (include) => include.target === dependency.mountPath,
    );
    const selectedCorner =
      requestedCorner ??
      (compiled.authority === "code" && existingLoads.length
        ? existingLoads[0]!.section
        : (config.environment.corner ?? caps.modelLibrary?.section));
    if (!selectedCorner || !profile.corners.includes(selectedCorner))
      return problem(
        "SIMULATION_CORNER_UNSUPPORTED",
        "Select a qualified model corner before preparation",
        "prepare",
      );
    const nominalSection = existingLoads[0]?.section;
    if (existingLoads.some((load) => load.section === undefined))
      return compilationProblem(
        existingLoads
          .filter((load) => load.section === undefined)
          .map((load) => ({
            code: "SIMULATION_MODEL_CORNER_CONFLICT",
            severity: "error",
            message:
              "A Profile model corner requires a section-selected .lib; plain .include cannot receive a corner point",
            path: load.path,
            sourceRef: originalLoadSpan(load),
          })),
      );
    if (
      existingLoads.some(
        (load) => load.section?.toLowerCase() !== nominalSection?.toLowerCase(),
      )
    )
      return compilationProblem(
        existingLoads.map((load) => ({
          code: "SIMULATION_MODEL_CORNER_CONFLICT",
          severity: "error",
          message:
            "The same Profile model library is loaded with conflicting sections",
          path: load.path,
          sourceRef: originalLoadSpan(load),
        })),
      );
    if (requestedCorner !== undefined && existingLoads.length) {
      // A repeated include can reach one physical .lib card more than once.
      // Rewrite each card in the prepared copy exactly once, retaining its
      // authored neighbours and their source-map offsets.
      const uniqueLoads = new Map(
        existingLoads.map((load) => [
          JSON.stringify([load.path, load.sourceRef.start.offset]),
          load,
        ]),
      );
      for (const load of [...uniqueLoads.values()].sort(
        (left, right) =>
          right.sourceRef.start.offset - left.sourceRef.start.offset,
      )) {
        const index = files.findIndex((file) => file.path === load.path);
        const file = files[index];
        const map = sourceMaps[index];
        const range =
          file &&
          librarySectionRange(
            file.text,
            load.sourceRef.start.offset,
            load.sourceRef.end.offset,
            load.section,
          );
        if (!file || !map || !range)
          return problem(
            "SIMULATION_CORNER_SOURCE_RANGE",
            "Cannot locate the Profile .lib section in the prepared source",
            "prepare",
          );
        const origin = locateSimulationText(map, range.start);
        const modelLoad =
          origin?.kind === "generated" &&
          origin.purpose === "canvas-circuit" &&
          compiled.modelDependencies?.some((d) => d.mountPath === load.target);
        if (origin?.kind !== "authored" && !modelLoad)
          return problem(
            "SIMULATION_CORNER_SOURCE_RANGE",
            "The Profile .lib section is not an authored or declared model dependency token",
            "prepare",
          );
        const mapped = replaceSimulationText(
          { ...file, ...map },
          range.start,
          range.end,
          selectedCorner,
          {
            kind: "generated",
            purpose: "run-variant",
            nominal: {
              path: file.path,
              startOffset:
                origin?.kind === "authored" ? origin.startOffset : range.start,
              endOffset:
                (origin?.kind === "authored"
                  ? origin.startOffset
                  : range.start) +
                range.end -
                range.start,
            },
          },
        );
        files[index] = { path: mapped.path, text: mapped.text };
        sourceMaps[index] = { path: mapped.path, segments: mapped.segments };
      }
    }
    if (!existingLoads.length) {
      if (!needsCanvasModels)
        return problem(
          "SIMULATION_CORNER_TARGET_MISSING",
          "The requested corner has no Profile model-library load in this source",
          "prepare",
        );
      if (
        !insertProfileLoad("Profile models (generated)", dependency.mountPath, {
          directive: "lib",
          section: selectedCorner,
        })
      )
        return problem(
          "SIMULATION_MODEL_PATH_INVALID",
          "The model mount cannot be represented as a literal SPICE include path",
          "prepare",
        );
    }
    selectedCorners.add(selectedCorner);
  }
  if (compiled.authority === "code" && selectedCorners.size) {
    // Independent library sections can describe different corners in one deck.
    if (selectedCorners.size === 1)
      [config.environment.corner] = selectedCorners;
    else delete config.environment.corner;
  }
  const loadedTargets = new Set(
    projectedGraph().includes.map((load) => load.target),
  );
  for (const libraryId of models.cellLibraries) {
    const library = cellLibraries.find((item) => item.cells === libraryId)!;
    let dependency = dependencies.find((item) => item.id === library.id);
    if (dependency && loadedTargets.has(dependency.mountPath)) continue;
    if (!dependency) {
      dependency = {
        id: library.id,
        sha256: library.sha256,
        mountPath: freeMountPath(libraryId, ".spice"),
      };
      dependencies.push(dependency);
    }
    if (
      !insertProfileLoad(
        "Profile standard cells (generated)",
        dependency.mountPath,
        { directive: library.directive },
      )
    )
      return problem(
        "SIMULATION_MODEL_PATH_INVALID",
        "The cell library mount cannot be represented as a literal SPICE include path",
        "prepare",
      );
  }
  const output = config.collection.rawfile;
  if (
    output !== null &&
    [
      folder.input.configPath,
      ...files.map((file) => file.path),
      ...dependencies.map((dep) => dep.mountPath),
    ].some(
      (path) =>
        path === output ||
        path.startsWith(`${output}/`) ||
        output.startsWith(`${path}/`),
    )
  )
    return compilationProblem([
      {
        code: "SIMULATION_COLLECTION_INPUT_COLLISION",
        severity: "error",
        message:
          "The collected rawfile must not overwrite an input or dependency",
        path: folder.input.configPath,
        field: "collection.rawfile",
      },
    ]);
  if (caps.maxInputFiles !== undefined && files.length > caps.maxInputFiles)
    return problem(
      "SIMULATION_INPUT_FILE_LIMIT",
      `This executor accepts ${caps.maxInputFiles} input files; this source input has ${files.length}. The Project can still be saved.`,
      "prepare",
    );
  const bytes = files.reduce(
    (count, file) => count + new TextEncoder().encode(file.text).length,
    0,
  );
  if (bytes > caps.maxInputBytes)
    return problem(
      "SIMULATION_INPUT_BYTE_LIMIT",
      `Prepared input is ${bytes} bytes; this executor accepts ${caps.maxInputBytes}. The Project can still be saved.`,
      "prepare",
    );
  const inputRevision = await sourceInputRevision(folder, compiled);
  const graph = inspectSimulationSourceGraph({
    ...folder.input,
    files: compiled.files,
  });
  const preparedGraph = projectedGraph();
  const qualification = modelQualification(
    profile,
    preparedGraph,
    models.devices,
    config.environment.corner,
    dependencies,
  );
  const trials = qualification.devices.filter(
    (device) => device.status === "unverified",
  );
  const analyses = literalSourceAnalyses(graph);
  const volume = sourceOutputVolumeWarning(graph, caps.maxOutputBytes);
  const unqualified = [...new Set(analyses.map((a) => a.kind))].filter(
    (kind) => !caps.analyses.includes(kind),
  );
  const advisories = ngspicePreparationWarnings(preparedGraph, {
    profileId: profile.id,
    ...(profile.devices ? { profileDevices: profile.devices } : {}),
    dependencies,
  });
  const preparedDeck = files[entryIndex]!.text;
  const signals = simulationSignals(project, folder.input);
  const input: ExecutionInput & { preparedDeck: string } = {
    mode: "raw",
    netlist: "",
    testbench: preparedDeck,
    preparedDeck,
    inputRevision,
    environment: {
      ...config.environment,
      ...(nominal?.settings.temp.value == null
        ? {}
        : { temperatureC: nominal.settings.temp.value }),
      ...(variant?.environment?.temperatureC === undefined
        ? {}
        : { temperatureC: variant.environment.temperatureC }),
    },
    entryPath: compiled.entry,
    files,
    dependencies,
    collection: config.collection,
  };
  // The drawn circuit and authored testbench files as sent are what the run's
  // netlist and testbench digests name (#1243, #1407). A raw run executes the
  // entry deck and its files alone, so these copies feed only the run's
  // digests (input metadata and the prepared digest). Each is sent only while
  // the whole serialized input stays within the input budget.
  const encoder = new TextEncoder();
  const fitsInputBudget = (candidate: ExecutionInput) =>
    encoder.encode(JSON.stringify(candidate)).length <= caps.maxInputBytes;
  const drawnCircuit = files
    .filter((file) => generatedPaths.has(file.path))
    .map((file) => file.text)
    .join("\n");
  if (drawnCircuit && fitsInputBudget({ ...input, netlist: drawnCircuit }))
    input.netlist = drawnCircuit;
  const authoredTestbench = files
    .filter((file) => !generatedPaths.has(file.path))
    .map((file) => file.text)
    .join("\n");
  if (
    preparedDeck &&
    authoredTestbench &&
    authoredTestbench !== preparedDeck &&
    fitsInputBudget({ ...input, testbench: authoredTestbench })
  )
    input.testbench = authoredTestbench;
  // Execution uses a compatibility config. Preserve the validated author JSON
  // before defaults or a sweep point can change its meaning.
  const declared = folder.input.files.find(
    (f) => f.path === folder.input.configPath,
  );
  // A temperature point may insert a new .temp after the title. Resolve its
  // effective value in the projected deck but cite the saved files and axis.
  const axisSource = (kind: "corner" | "temperature") => {
    const path = folder.input.configPath + "#runPlan.axes";
    const index =
      config.runPlan.mode === "sweep"
        ? config.runPlan.axes.findIndex((a) => a.kind === kind)
        : -1;
    return index < 0 ? path : path + "." + index;
  };
  const nativeOptions = (source: typeof graph) =>
    experimentOptions(
      { profileId: profile.id },
      folder.input.configPath,
      source,
      [],
    );
  const authored =
    variant?.environment?.temperatureC === undefined
      ? graph
      : inspectSimulationSourceGraph(folder.input);
  const options = nominal ?? nativeOptions(authored);
  if (authored !== graph) {
    const { value } = nativeOptions(graph).settings.temp;
    options.settings.temp.value = value;
    if (value !== null)
      options.settings.temp.source = axisSource("temperature");
  }
  const experiment = {
    ...nominal,
    inputRevision,
    digestCoverage: {
      netlist: !drawnCircuit
        ? "empty"
        : input.netlist === drawnCircuit
          ? "generated"
          : "budget-empty",
      testbench:
        input.testbench === authoredTestbench ? "files" : "budget-entry",
    },
    statements: authored.statements.flatMap(({ path, statement }) => {
      if (
        statement.kind !== "directive" &&
        statement.kind !== "control_command"
      )
        return [];
      const name =
        statement.kind === "directive" ? statement.name : statement.command;
      return /^(op|dc|ac|tran|noise|meas|measure)$/iu.test(name)
        ? [
            {
              path,
              line: statement.sourceRef.start.line,
              text: statement.rawText.trim(),
            },
          ]
        : [];
    }),
    entry: folder.input.entry,
    configPath: folder.input.configPath,
    declared: JSON.parse(declared?.text ?? "") as Record<string, unknown>,
    circuit: nominal?.circuit ?? {
      ...drawnFixture(folder.input, compiled.generated),
      parasitics: { mode: "unknown" as const },
    },
    settings: options.settings,
    transients: options.transients,
    bindings: folder.input.circuitBindings,
    profileId: profile.id,
    simulator: "ngspice",
    simulatorSource: nominal?.declared.environment.simulator
      ? nominal.configPath + "#environment.simulator"
      : "Profile " + profile.id,
    models: dependencies.map((dep) => {
      const load = preparedGraph.includes.find(
        (l) => l.target === dep.mountPath,
      );
      if (!load) return { ...dep, section: null, source: null };
      const original =
        authored.includes.find((l) => l.target === dep.mountPath) ??
        initialGraph.includes.find((l) => l.target === dep.mountPath);
      let source = "Profile " + profile.id + " default";
      if (nominal && load.path === nominal.generatedInclude) {
        const index = nominal.declared.environment.models?.findIndex(
          (m) => m.id === dep.id,
        );
        source = `${nominal.configPath}#environment.models.${index}`;
      } else if (
        requestedCorner !== undefined &&
        libraries.some((lib) => lib.id === dep.id)
      ) {
        source = axisSource("corner");
      } else if (original) {
        source = `${original.path}:${original.sourceRef.start.line}`;
      }
      return { ...dep, section: load.section ?? null, source };
    }),
  };
  return {
    ok: true as const,
    input,
    qualification,
    experiment,
    digest: await sha256(JSON.stringify(input)),
    vectors: compiled.vectors,
    signalNames: Object.fromEntries(
      Object.entries(signals).map(([key, signal]) => [key, signal.label]),
    ),
    signalTargets: Object.fromEntries(
      Object.entries(signals).map(([key, signal]) => [key, signal.targets]),
    ),
    outputs: compiled.outputs,
    deviceOperatingPoints: compiled.deviceOperatingPoints,
    measurements: config.measurements,
    warnings: [
      ...netlistRunWarnings([...compiled.warnings, ...diagnostics]),
      ...models.warnings,
      ...(volume ? [volume] : []),
      ...(trials.length
        ? [
            `Unverified device analyses (trial run allowed): ${trials.map((d) => `${d.master} ${d.analysis} @ ${d.corner ?? "unspecified corner"}`).join(", ")}.`,
          ]
        : []),
      ...(unqualified.length
        ? [
            `Native analyses ${unqualified.join(", ")} are outside this Profile's qualified scope; the run remains allowed.`,
          ]
        : []),
      ...advisories,
    ],
    authoredFiles: compiled.authoredFiles,
    generated: compiled.generated,
    sourceMaps,
    ...(compiled.modelSources?.length
      ? { modelSources: compiled.modelSources }
      : {}),
  };
}
