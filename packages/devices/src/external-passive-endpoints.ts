import {
  foldNetName,
  routeEndpoints,
  type CircuitProject,
  type SchematicDocument,
} from "@icm/model";
import {
  bindsExternalAsPassive,
  resolveExternalTerminalBindings,
} from "./gate-cell.js";

function* terminalReferences(document: SchematicDocument) {
  for (const net of document.nets) yield* net.terminals;
  for (const route of document.routes)
    for (const endpoint of routeEndpoints(route))
      if (endpoint.kind === "terminal") yield endpoint;
  for (const mark of document.noConnects) yield mark.endpoint;
}

/** Older external passives used their model's formal names as Net and Route endpoints. */
export function withExternalPassiveEndpoints(
  project: CircuitProject,
  endpointNames: "symbol" | "formal",
): CircuitProject {
  if (!project.externalSubcircuitDefinitions.length) return project;
  const definitions = new Map(
    project.externalSubcircuitDefinitions.map((definition) => [
      definition.id,
      definition,
    ]),
  );
  const documents = project.documents.map((document) => {
    const aliases = new Map<string, Map<string, string>>();
    for (const instance of document.instances) {
      const binding = instance.netlist?.binding;
      if (
        binding?.kind !== "external-subcircuit" ||
        !bindsExternalAsPassive(instance.symbolId)
      )
        continue;
      const definition = definitions.get(binding.definitionId);
      if (!definition) continue;
      const component = project.componentDefinitions?.find(
        ({ symbol }) => symbol.id === instance.symbolId,
      );
      const call = resolveExternalTerminalBindings(
        definition,
        instance.symbolId,
        component,
      );
      if (call.source !== "library") continue;
      const names = new Map<string, string>();
      for (const { pinName, targetName } of call.terminals) {
        if (pinName === targetName) continue;
        if (endpointNames === "symbol")
          names.set(foldNetName(targetName), pinName);
        else names.set(foldNetName(pinName), targetName);
      }
      if (names.size) aliases.set(instance.id, names);
    }
    if (!aliases.size) return document;
    const resolve = (ref: { instanceId: string; pinName: string }) =>
      aliases.get(ref.instanceId)?.get(foldNetName(ref.pinName)) ?? ref.pinName;
    for (const ref of terminalReferences(document)) {
      if (resolve(ref) === ref.pinName) continue;
      const copy = structuredClone(document);
      for (const endpoint of terminalReferences(copy))
        endpoint.pinName = resolve(endpoint);
      return copy;
    }
    return document;
  });
  return documents.some(
    (document, index) => document !== project.documents[index],
  )
    ? { ...project, documents }
    : project;
}
