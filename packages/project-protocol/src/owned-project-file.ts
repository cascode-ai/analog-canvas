/**
 * Current portable Project File schema. This number is independent of the
 * normalized runtime model schema exported by @icm/model.
 */
import { withExternalPassiveEndpoints } from "@icm/devices";
import { createProjectSymbolResolver } from "@icm/symbols";
import type { CircuitProject, SchematicDocument } from "@icm/model";
import { ProjectFormatError } from "./diagnostics.js";
import {
  encodeProjectFile as encodeOwned,
  decodeProjectFile as decodeOwned,
} from "./owned-project-v59.js";
import {
  compactProjectFile,
  expandProjectFile,
  type CompactProjectFileOptions,
} from "./compact-project-file.js";
import {
  captureSourceConnectivity,
  materializeSourceConnectivity,
  type SourceConnectivity,
} from "./source-connectivity.js";
import fileFormat from "./file-format.json" with { type: "json" };
import {
  AUTHORED_GLOBAL_NET_FILE_VERSION,
  AUTHORED_PIN_ORDER_FILE_VERSION,
  NETLIST_SETTINGS_FILE_VERSION,
  MOS_PLACEMENT_DEFAULTS_FILE_VERSION,
} from "./version.js";
export const CURRENT_PROJECT_FILE_VERSION = fileFormat.write;
export const MAX_READABLE_PROJECT_FILE_VERSION = fileFormat.read;
export const CAN_WRITE_MOS_PLACEMENT_DEFAULTS =
  CURRENT_PROJECT_FILE_VERSION >= MOS_PLACEMENT_DEFAULTS_FILE_VERSION;

export function needsMosPlacementDefaultsWriter(
  document: SchematicDocument,
): boolean {
  return (
    !CAN_WRITE_MOS_PLACEMENT_DEFAULTS &&
    document.instances.some(
      (instance) => instance.netlist?.placementDefaults !== undefined,
    )
  );
}
export const CAN_WRITE_AUTHORED_GLOBAL_NETS =
  CURRENT_PROJECT_FILE_VERSION >= AUTHORED_GLOBAL_NET_FILE_VERSION;

export function needsAuthoredGlobalNetWriter(
  document: SchematicDocument,
): boolean {
  return (
    !CAN_WRITE_AUTHORED_GLOBAL_NETS &&
    document.connectivityEvidence.some(
      (evidence) =>
        evidence.kind === "name-claim" &&
        evidence.owner.kind === "authored-global",
    )
  );
}

export const CAN_WRITE_AUTHORED_PIN_ORDER =
  CURRENT_PROJECT_FILE_VERSION >= AUTHORED_PIN_ORDER_FILE_VERSION;

export function needsAuthoredPinOrderWriter(
  document: SchematicDocument,
): boolean {
  return (
    !CAN_WRITE_AUTHORED_PIN_ORDER && document.netlist?.pinOrder !== undefined
  );
}

export const CAN_WRITE_NETLIST_SETTINGS =
  CURRENT_PROJECT_FILE_VERSION >= NETLIST_SETTINGS_FILE_VERSION;

export function needsNewPresetFormat(names: readonly string[]): boolean {
  return (
    names.length > 4 || names.some((name) => !/^(w|l|m|nf|ng)$/iu.test(name))
  );
}

export function usesNetlistSettings(
  netlist: SchematicDocument["instances"][number]["netlist"],
): boolean {
  return Boolean(
    netlist?.followGlobal ||
    (netlist?.placementDefaults &&
      needsNewPresetFormat(netlist.placementDefaults)),
  );
}

export function needsNetlistSettingsWriter(
  document: SchematicDocument,
): boolean {
  return (
    !CAN_WRITE_NETLIST_SETTINGS &&
    document.instances.some(({ netlist }) => usesNetlistSettings(netlist))
  );
}

export function requiresNewerProjectWriter(project: CircuitProject): boolean {
  return (
    (!CAN_WRITE_NETLIST_SETTINGS && project.netlistSettings !== undefined) ||
    project.documents.some(needsProjectFileWriter)
  );
}

export function needsProjectFileWriter(document: SchematicDocument): boolean {
  return (
    needsNetlistSettingsWriter(document) ||
    needsMosPlacementDefaultsWriter(document) ||
    needsAuthoredGlobalNetWriter(document) ||
    needsAuthoredPinOrderWriter(document)
  );
}

type Value = Record<string, any>;

/** Check shared targets before the codec expands per-type defaults. */
export function rejectModelSelection(raw: Value): void {
  const check = (target: unknown, path: (string | number)[]) => {
    if (target && typeof target === "object" && Object.hasOwn(target, "origin"))
      throw new ProjectFormatError([
        {
          code: "INVALID_PROJECT",
          path: [...path, "origin"],
          message: "Explicit model selection requires Project schema 85",
        },
      ]);
  };
  const defaults = raw.defaults?.instancesByType;
  if (defaults && typeof defaults === "object")
    for (const [type, entry] of Object.entries(defaults as Value))
      check(entry?.target, ["defaults", "instancesByType", type, "target"]);
  if (!Array.isArray(raw.documents)) return;
  raw.documents.forEach((document, index) => {
    if (!Array.isArray(document?.instances)) return;
    document.instances.forEach(
      (instance: Value | null, instanceIndex: number) => {
        const path = ["documents", index, "instances", instanceIndex];
        check(instance?.target, [...path, "target"]);
        check(instance?.netlist?.binding, [...path, "netlist", "binding"]);
      },
    );
  });
}

/** Drafting arcs exist from schema 87. */
export function rejectDraftingArcs(raw: Value): void {
  if (!Array.isArray(raw.documents)) return;
  raw.documents.forEach((document: Value, index: number) => {
    const objects = document?.drafting?.objects;
    if (!Array.isArray(objects)) return;
    objects.forEach((object: Value | null, objectIndex: number) => {
      if (object?.kind === "arc")
        throw new ProjectFormatError([
          {
            code: "INVALID_PROJECT",
            path: [
              "documents",
              index,
              "drafting",
              "objects",
              objectIndex,
              "kind",
            ],
            message: "Drafting arcs require Project schema 87",
          },
        ]);
    });
  });
}

/** External definitions declare bus terminals from schema 88 (#2728). */
export function rejectExternalBusTerminals(raw: Value): void {
  if (!Array.isArray(raw.externalSubcircuitDefinitions)) return;
  raw.externalSubcircuitDefinitions.forEach(
    (definition: Value | null, index: number) => {
      if (!Array.isArray(definition?.terminals)) return;
      definition.terminals.forEach(
        (terminal: Value | null, terminalIndex: number) => {
          if (terminal && Object.hasOwn(terminal, "signal"))
            throw new ProjectFormatError([
              {
                code: "INVALID_PROJECT",
                path: [
                  "externalSubcircuitDefinitions",
                  index,
                  "terminals",
                  terminalIndex,
                  "signal",
                ],
                message:
                  "A bus terminal on an external definition requires Project schema 88",
              },
            ]);
        },
      );
    },
  );
}

/**
 * A symbol pin's name orientation is written from schema 89 (#2731). Symbols
 * sit in Library parts, Cell and circuit artwork and a draft's last valid
 * artwork, so every `pins` or `auxiliaryPins` entry is checked wherever it
 * is. A draft's `artworkText` is unparsed text any reader keeps verbatim.
 */
export function rejectPinNameOrientation(raw: Value): void {
  const visit = (value: unknown, path: (string | number)[]): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, [...path, index]));
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if ((key === "pins" || key === "auxiliaryPins") && Array.isArray(child))
        child.forEach((pin: Value | null, index: number) => {
          if (
            pin?.presentation &&
            typeof pin.presentation === "object" &&
            Object.hasOwn(pin.presentation, "nameOrientation")
          )
            throw new ProjectFormatError([
              {
                code: "INVALID_PROJECT",
                path: [...path, key, index, "presentation", "nameOrientation"],
                message: "A pin name orientation requires Project schema 89",
              },
            ]);
        });
      visit(child, [...path, key]);
    }
  };
  visit(raw, []);
}

/** Member-specific No Connect declarations are explicit from schema 77. */
export function rejectMemberNoConnect(raw: Value): void {
  if (!Array.isArray(raw.documents)) return;
  raw.documents.forEach((document: Value, index: number) => {
    if (!Array.isArray(document?.noConnects)) return;
    document.noConnects.forEach((mark: Value, markIndex: number) => {
      if (mark?.endpoint && Object.hasOwn(mark.endpoint, "memberId"))
        throw new ProjectFormatError([
          {
            code: "INVALID_PROJECT",
            path: [
              "documents",
              index,
              "noConnects",
              markIndex,
              "endpoint",
              "memberId",
            ],
            message: "Member No Connect requires Project schema 77",
          },
        ]);
    });
  });
}

/** Schema 75 understood ranges, but not ordered expressions or slice selectors. */
export function rejectOrderedSignals(raw: Value): void {
  const records = (value: unknown): Value[] =>
    Array.isArray(value)
      ? value.filter(
          (item) => item && typeof item === "object" && !Array.isArray(item),
        )
      : [];
  const reject = (path: (string | number)[], message: string): never => {
    throw new ProjectFormatError([{ code: "INVALID_PROJECT", path, message }]);
  };
  const checkBinding = (annotation: Value, path: (string | number)[]) => {
    for (const field of ["bind", "binding"]) {
      const binding = annotation[field];
      if (
        binding &&
        typeof binding === "object" &&
        Object.hasOwn(binding, "memberEndpoints")
      )
        reject(
          [...path, field, "memberEndpoints"],
          "Slice selectors require Project schema 76",
        );
    }
  };
  records(raw.documents).forEach((document, index) => {
    const path = ["documents", index];
    const checkExpression = (owner: Value, ownerPath: (string | number)[]) => {
      if (
        typeof owner.signal?.expression === "string" &&
        owner.signal.expression.includes(",")
      )
        reject(
          [...ownerPath, "signal", "expression"],
          "Ordered signal expressions require Project schema 76",
        );
    };
    records(document.netlist?.terminals).forEach((terminal, i) =>
      checkExpression(terminal, [...path, "netlist", "terminals", i]),
    );
    records(document.connectivityEvidence).forEach((evidence, i) =>
      checkExpression(evidence, [...path, "connectivityEvidence", i]),
    );
    records(document.annotations).forEach((annotation, i) =>
      checkBinding(annotation, [...path, "annotations", i]),
    );
    records(document.instances).forEach((instance, i) =>
      records(instance.labels).forEach((annotation, j) =>
        checkBinding(annotation, [...path, "instances", i, "labels", j]),
      ),
    );
  });
}

/** Old envelopes never infer or accept new member-qualified connectivity. */
export function rejectSignalMembers(raw: Value): void {
  const records = (value: unknown): Value[] =>
    Array.isArray(value)
      ? value.filter(
          (item) => item && typeof item === "object" && !Array.isArray(item),
        )
      : [];
  const check = (
    value: unknown,
    fields: string[],
    path: (string | number)[],
  ) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    for (const field of fields)
      if (Object.hasOwn(value, field))
        throw new ProjectFormatError([
          {
            code: "INVALID_PROJECT",
            path: [...path, field],
            message: "Signal members require Project schema 75",
          },
        ]);
  };
  const artwork = (
    definition: Value | undefined,
    path: (string | number)[],
  ) => {
    records(definition?.symbol?.pins).forEach((pin, index) =>
      check(pin, ["signalMembers"], [...path, "symbol", "pins", index]),
    );
    records(definition?.symbol?.variants).forEach((variant, index) =>
      records(variant.auxiliaryPins).forEach((pin, pinIndex) =>
        check(
          pin,
          ["signalMembers"],
          [...path, "symbol", "variants", index, "auxiliaryPins", pinIndex],
        ),
      ),
    );
  };
  records(raw.componentDefinitions).forEach((definition, index) =>
    artwork(definition, ["componentDefinitions", index]),
  );
  records(raw.modelSources).forEach((source, sourceIndex) =>
    records(source.draft?.authoring).forEach((candidate, index) => {
      const path = ["modelSources", sourceIndex, "draft", "authoring", index];
      artwork(candidate.lastValidArtwork, [...path, "lastValidArtwork"]);
      artwork(candidate.legacyRepair?.baseline, [
        ...path,
        "legacyRepair",
        "baseline",
      ]);
    }),
  );
  records(raw.documents).forEach((document, index) => {
    const path = ["documents", index];
    records(document.netlist?.terminals).forEach((terminal, i) =>
      check(terminal, ["signal"], [...path, "netlist", "terminals", i]),
    );
    records(document.connectivityEvidence).forEach((evidence, i) =>
      check(evidence, ["signal"], [...path, "connectivityEvidence", i]),
    );
    const checkAnnotation = (
      annotation: Value,
      annotationPath: (string | number)[],
    ) => {
      for (const field of ["bind", "binding"])
        check(
          annotation[field],
          ["memberEndpoint", "memberEndpoints"],
          [...annotationPath, field],
        );
    };
    records(document.annotations).forEach((annotation, i) =>
      checkAnnotation(annotation, [...path, "annotations", i]),
    );
    records(document.instances).forEach((instance, i) =>
      records(instance.labels).forEach((annotation, j) =>
        checkAnnotation(annotation, [...path, "instances", i, "labels", j]),
      ),
    );
    records(document.routes).forEach((route, i) => {
      const rp = [...path, "routes", i];
      check(route, ["members"], rp);
      check(route.start, ["memberId"], [...rp, "start"]);
      check(route.end, ["memberId"], [...rp, "end"]);
      records(route.legs).forEach((leg, j) => {
        check(leg, ["memberId"], [...rp, "legs", j]);
        check(
          leg.to?.endpoint,
          ["memberId"],
          [...rp, "legs", j, "to", "endpoint"],
        );
      });
    });
    records(document.junctions).forEach((junction, i) => {
      check(junction, ["members"], [...path, "junctions", i]);
      check(
        junction.contactAnchor,
        ["memberId"],
        [...path, "junctions", i, "contactAnchor"],
      );
    });
    records(document.nets).forEach((net, i) => {
      check(net.at, ["memberId"], [...path, "nets", i, "at"]);
      records(net.terminals).forEach((terminal, j) =>
        check(terminal, ["memberId"], [...path, "nets", i, "terminals", j]),
      );
    });
    records(document.noConnects).forEach((mark, i) =>
      check(
        mark.endpoint,
        ["memberId"],
        [...path, "noConnects", i, "endpoint"],
      ),
    );
    for (const kind of ["contacts", "unrouted"])
      if (Array.isArray(document.connections?.[kind]))
        document.connections[kind].forEach((link: unknown, i: number) =>
          records(link).forEach((endpoint, j) =>
            check(endpoint, ["memberId"], [...path, "connections", kind, i, j]),
          ),
        );
  });
}

/** An object's kept Document style first appears in schema 64. */
export function rejectKeptDocumentStyle(raw: Value): void {
  if (!Array.isArray(raw.documents)) return;
  const scan = (items: unknown, path: (string | number)[]) => {
    if (!Array.isArray(items)) return;
    items.forEach((item, index) => {
      if (
        item &&
        typeof item === "object" &&
        Object.hasOwn(item, "documentStyle")
      )
        throw new ProjectFormatError([
          {
            code: "INVALID_PROJECT",
            path: [...path, index, "documentStyle"],
            message: "A kept Document style requires Project schema 64",
          },
        ]);
    });
  };
  raw.documents.forEach((document: Value | null, index: number) => {
    if (!document || typeof document !== "object") return;
    const path = ["documents", index];
    for (const key of [
      "instances",
      "annotations",
      "routes",
      "junctions",
      "noConnects",
    ])
      scan(document[key], [...path, key]);
    if (Array.isArray(document.instances))
      document.instances.forEach((instance: Value | null, instanceIndex) =>
        scan(instance?.labels, [...path, "instances", instanceIndex, "labels"]),
      );
    scan(document.drafting?.objects, [...path, "drafting", "objects"]);
  });
}

export function encodeProjectFile(
  project: CircuitProject,
  version = CURRENT_PROJECT_FILE_VERSION,
  options: CompactProjectFileOptions = {},
): Value {
  if (version < AUTHORED_PIN_ORDER_FILE_VERSION)
    project = withExternalPassiveEndpoints(project, "formal");
  const owned = encodeOwned(project) as Value;
  const connections = captureSourceConnectivity(project);
  for (const [index, document] of owned.documents.entries()) {
    document.nets = connections[index]!.nets;
    document.connections = connections[index]!.connections;
    for (const route of document.routes) {
      delete route.netId;
      if (route.members)
        route.members = route.members.map(
          ({ netId: _netId, ...member }: Value) => member,
        );
    }
    for (const junction of document.junctions) {
      delete junction.netId;
      if (junction.members)
        junction.members = junction.members.map(
          ({ netId: _netId, ...member }: Value) => member,
        );
    }
  }
  owned.schemaVersion = version;
  return compactProjectFile(owned, options);
}

export function decodeProjectFile(raw: Value): Value {
  if (raw.schemaVersion === 59) return decodeOwned(raw);
  try {
    const owned = expandProjectFile(raw);
    const sources: SourceConnectivity[] = [];
    for (const document of owned.documents) {
      sources.push({ nets: document.nets, connections: document.connections });
      delete document.connections;
      document.nets = document.nets.map((net: Value) => ({
        id: net.id,
        terminals: [],
      }));
      for (const route of document.routes) {
        if (Object.hasOwn(route, "netId"))
          throw new Error("Route netId is derived; edit its endpoints instead");
        route.netId = "pending-network";
        for (const member of route.members ?? []) {
          if (Object.hasOwn(member, "netId"))
            throw new Error(
              "Route member netId is derived; edit its endpoint mapping instead",
            );
          member.netId = "pending-network";
        }
      }
      for (const junction of document.junctions) {
        if (Object.hasOwn(junction, "netId"))
          throw new Error(
            "Junction netId is derived; edit its connections instead",
          );
        junction.netId = "pending-network";
        for (const member of junction.members ?? []) {
          if (Object.hasOwn(member, "netId"))
            throw new Error(
              "Junction member netId is derived; edit its connections instead",
            );
          member.netId = "pending-network";
        }
      }
    }
    const decoded = decodeOwned(owned, {
      allowParameterShowValue: raw.schemaVersion >= 61,
      allowFormulaFormat: raw.schemaVersion >= 62,
      allowSourceControl: raw.schemaVersion >= 65,
    }) as unknown as CircuitProject;
    const resolver = createProjectSymbolResolver(decoded, []);
    decoded.documents.forEach((document, index) =>
      materializeSourceConnectivity(document, sources[index]!, resolver),
    );
    return decoded as unknown as Value;
  } catch (error) {
    if (error instanceof ProjectFormatError) throw error;
    throw new ProjectFormatError([
      {
        code: "INVALID_PROJECT",
        path: [],
        message: error instanceof Error ? error.message : String(error),
      },
    ]);
  }
}
