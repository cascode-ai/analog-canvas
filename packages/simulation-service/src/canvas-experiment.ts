import type {
  CanvasExperiment,
  CircuitProject,
  SimulationSourceInput,
  SourceSpan,
} from "@icm/model";
import { formatModelLibrarySelection } from "@icm/spice-run";
import {
  insertSimulationText,
  mapSimulationFile,
  type MappedSimulationFile,
  type NgspiceGeneratedSimulationFile,
  type NgspiceSourceSimulationCompilation,
  inspectSimulationSourceGraph,
  type SimulationSourceDiagnostic,
  type SimulationSourceGraph,
} from "@icm/netlist";
import { experimentOptions } from "./experiment-options.js";

type Context = {
  input: SimulationSourceInput;
  graph: SimulationSourceGraph;
  uncertainLoads: Set<SourceSpan>;
  diagnostics: SimulationSourceDiagnostic[];
};

function conflict(
  { input, diagnostics }: Context,
  field: string,
  message: string,
  code = "SIMULATION_BINDING_CONFLICT",
) {
  diagnostics.push({
    code,
    severity: "error",
    field,
    path: input.configPath,
    message: `${input.configPath}#${field}: ${message}`,
  });
}

export function drawnFixture(
  input: SimulationSourceInput,
  generated: NgspiceGeneratedSimulationFile[],
) {
  const root = input.circuitBindings.find((b) => b.emission === "top-level");
  const printed = generated.find((g) => g.bindingId === root?.id);
  return {
    topCellId: printed ? root?.documentId : undefined,
    netlist: printed?.path,
    fixture: printed?.instances
      .filter((i) => i.documentId === root?.documentId)
      .map((i) => ({
        ...i,
        card: printed.text.slice(i.startOffset, i.endOffset),
      })),
  };
}

function boundCircuit(
  ctx: Context,
  circuit: CanvasExperiment["circuit"],
  project: CircuitProject,
  generated: NgspiceGeneratedSimulationFile[],
) {
  const { input, graph, uncertainLoads } = ctx;
  const drawing = drawnFixture(input, generated);
  if (circuit && drawing.topCellId !== circuit.topCellId)
    conflict(
      ctx,
      "circuit.topCellId",
      `Bind and include the top-level Cell in input.circuitBindings (${drawing.topCellId ?? "missing"}).`,
    );
  if (circuit && circuit.netlist !== drawing.netlist)
    conflict(
      ctx,
      "circuit.netlist",
      `Use the top-level binding path ${drawing.netlist ?? "(missing)"}.`,
    );
  if (drawing.netlist) {
    const loads = graph.includes.filter(
      (load) => load.target === drawing.netlist,
    );
    if (
      loads.length !== 1 ||
      loads.some(
        (load) =>
          load.section !== undefined || uncertainLoads.has(load.sourceRef),
      )
    )
      conflict(
        ctx,
        "circuit.netlist",
        `Load ${drawing.netlist} once with an unconditional root .include before .end. Remove any section selection.`,
      );
  }

  const top = project.documents.find((d) => d.id === drawing.topCellId);
  const instance = top?.instances.find((i) => i.id === circuit?.dutInstance);
  const binding = instance?.netlist?.binding;
  const dut =
    binding?.kind === "subcircuit" &&
    drawing.fixture?.some((i) => i.instanceId === instance?.id)
      ? instance
      : undefined;
  if (circuit?.dutInstance && !dut)
    conflict(
      ctx,
      "circuit.dutInstance",
      `Choose a generated child Cell Instance ID from ${top?.id ?? "the bound Testbench"}.`,
    );

  const parasitics = circuit?.parasitics ?? { mode: "unknown" as const };
  if (parasitics.mode === "external") {
    const { file, target, load } = parasitics;
    const hasFile = input.files.some(
      (f) =>
        f.path === file &&
        f.text.trim() &&
        file !== input.entry &&
        file !== input.configPath,
    );
    let reason = `External ${load} binding is unsupported. Supply a verified embedded extraction or export for local simulation.`;
    if (!hasFile)
      reason = "Missing a distinct, nonempty saved extraction file.";
    else if (target !== dut?.id)
      reason = "The target must identify the drawn DUT.";
    else if (graph.includes.filter((l) => l.target === file).length > 1)
      reason = "The file would load twice. Remove duplicate includes.";
    conflict(
      ctx,
      "circuit.parasitics",
      `${file}: ${reason}`,
      "SIMULATION_PARASITICS_INVALID",
    );
  }
  return {
    parasitics,
    ...drawing,
    dutInstance: dut?.id,
    dutCellId:
      binding?.kind === "subcircuit" ? binding.childDocumentId : undefined,
  };
}

function modelLoads(
  ctx: Context,
  models: CanvasExperiment["environment"]["models"],
) {
  const { input, graph, diagnostics, uncertainLoads } = ctx;
  const sections = new Map<string, { source: string; section: string }>();
  const lines: string[] = [];
  const redundant = (message: string) =>
    diagnostics.push({
      code: "SIMULATION_SETTING_REDUNDANT",
      severity: "warning",
      message,
    });
  const location = (load: SimulationSourceGraph["includes"][number]) =>
    `${load.path}:${load.sourceRef.start.line}`;
  // A mounted library still affects execution when JSON leaves its section to SPICE.
  const native = new Map<string, SimulationSourceGraph["includes"][number]>();
  for (const { mountPath } of input.dependencies) {
    const loads = graph.includes.filter((load) => load.target === mountPath);
    const existing = loads[0];
    if (!existing) continue;
    const index = models?.findIndex((model) => model.file === mountPath) ?? -1;
    const field =
      index < 0
        ? "environment.models"
        : "environment.models." + index + ".file";
    if (uncertainLoads.has(existing.sourceRef))
      conflict(
        ctx,
        field,
        `Remove the scoped or conditional library load at ${location(existing)}.`,
      );
    else if (loads.length > 1)
      conflict(
        ctx,
        field,
        `Remove repeated model loads at ${loads.map(location).join(", ")}.`,
      );
    else native.set(mountPath, existing);
  }
  for (const [index, model] of (models ?? []).entries()) {
    const field = `environment.models.${index}`;
    const source = `${input.configPath}#${field}`;
    const dep = input.dependencies.find((d) => d.id === model.id);
    if (!dep) {
      conflict(
        ctx,
        field + ".id",
        `Select an id mounted by input.dependencies for ${model.file}.`,
      );
      continue;
    }
    if (
      dep.mountPath !== model.file ||
      model.file.includes('"') ||
      model.file.trim() !== model.file
    ) {
      conflict(
        ctx,
        field + ".file",
        `Use the SPICE-compatible mountPath of ${model.id} (${dep.mountPath}) in input.dependencies.`,
      );
      continue;
    }
    if (dep.sha256 !== model.dependencySha256) {
      conflict(
        ctx,
        field + ".dependencySha256",
        `Match the input.dependencies digest of ${model.id} (${dep.sha256}).`,
      );
      continue;
    }
    const section = model.section.toLowerCase();
    const previous = sections.get(model.id);
    if (previous) {
      if (section !== previous.section)
        conflict(
          ctx,
          field + ".section",
          `Conflicts with ${previous.source}. Remove one declaration or change the section.`,
        );
      else redundant(`${source} duplicates ${previous.source}. Loading once.`);
      continue;
    }
    sections.set(model.id, { source, section });
    const existing = native.get(model.file);
    if (!existing)
      lines.push(
        formatModelLibrarySelection({
          directive: "lib",
          path: model.file,
          section,
        }),
      );
    else if (existing.section?.toLowerCase() === section)
      redundant(
        `${location(existing)} already loads ${source}. Using one native load.`,
      );
    else
      diagnostics.push({
        code: "SIMULATION_MODEL_CORNER_CONFLICT",
        severity: "error",
        field: field + ".section",
        path: existing.path,
        sourceRef: existing.sourceRef,
        message: `${location(existing)} (${existing.section ?? "include"}) conflicts with ${source}.section (${model.section}). Remove the native load or change its section.`,
      });
  }
  return lines;
}

function insertEnvironment(
  ctx: Context,
  files: MappedSimulationFile[],
  lines: string[],
) {
  const { input } = ctx;
  const path = "canvas-experiment.inc";
  const occupied = [
    input.configPath,
    ...files.map((f) => f.path),
    ...input.dependencies.map((d) => d.mountPath),
  ];
  if (occupied.some((p) => p === path || p.startsWith(path + "/"))) {
    conflict(
      ctx,
      "environment",
      `Rename the input at ${path}. The generated include is read-only.`,
    );
    return;
  }
  const index = files.findIndex((f) => f.path === input.entry);
  const entry = files[index]!;
  const end = entry.text.indexOf("\n");
  const relative = "../".repeat(input.entry.split("/").length - 1) + path;
  const origin = { kind: "generated", purpose: "environment" } as const;
  files[index] = insertSimulationText(
    entry,
    end < 0 ? entry.text.length : end + 1,
    (end < 0 ? "\n" : "") + `.include "${relative}"\n`,
    origin,
  );
  // The receipt digests one contiguous Testbench range, before the drawings.
  files.splice(
    index + 1,
    0,
    mapSimulationFile(path, lines.join("\n") + "\n", origin),
  );
  return path;
}

/** Preserve the immutable compiled sources for revision checks and the drawing preview. */
export function prepareExperimentFiles(
  project: CircuitProject,
  input: SimulationSourceInput,
  compiled: Extract<NgspiceSourceSimulationCompilation, { ok: true }>,
) {
  const diagnostics: SimulationSourceDiagnostic[] = [];
  const { experiment: declared, generated } = compiled;
  if (!declared)
    return {
      files: structuredClone(compiled.files),
      sourceMaps: structuredClone(compiled.sourceMaps),
      diagnostics,
    };
  const files = compiled.files.map((f, i) => ({
    ...f,
    ...compiled.sourceMaps[i]!,
  }));
  const graph = inspectSimulationSourceGraph({
    ...input,
    files,
    circuitBindings: [],
  });
  const { settings, options, transients, uncertainLoads } = experimentOptions(
    declared.environment,
    input.configPath,
    graph,
    diagnostics,
  );
  const ctx = { input, graph, diagnostics, uncertainLoads };
  if (declared.testbench && declared.testbench.entry !== input.entry)
    conflict(
      ctx,
      "testbench.entry",
      `Use the saved input.entry ${input.entry}.`,
    );
  const circuit = boundCircuit(ctx, declared.circuit, project, generated);
  const lines = modelLoads(ctx, declared.environment.models);
  if (options.length) lines.push(".option " + options.join(" "));
  const generatedInclude = lines.length
    ? insertEnvironment(ctx, files, lines)
    : undefined;
  return {
    files: files.map(({ path, text }) => ({ path, text })),
    sourceMaps: files.map(({ path, segments }) => ({ path, segments })),
    diagnostics,
    nominal: {
      declared,
      configPath: input.configPath,
      entry: input.entry,
      circuit,
      settings,
      transients,
      generatedInclude,
    },
  };
}
