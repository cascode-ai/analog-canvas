import {
  CircuitProjectSchema,
  CURRENT_MODEL_SCHEMA_VERSION,
  isFrozenSnapshot,
  validateProjectSnapshot,
} from "@icm/model";
import type { CircuitProject } from "@icm/model";
import {
  withExternalPassiveEndpoints,
  reviewedExternalDefinitionBinding,
  capturedExternalParameter,
} from "@icm/devices";
import { collectProjectModelSources } from "@icm/netlist";

import {
  ProjectFormatError,
  type ProjectLoadResult,
  type ProjectParseResult,
} from "./diagnostics.js";
import {
  ProjectMigrationError,
  upgradeSchema24To25,
  upgradeSchema25To26,
  upgradeSchema26To27,
  upgradeSchema27To28,
  upgradeSchema28To29,
  upgradeSchema29To30,
  upgradeSchema30To31,
  upgradeSchema31To32,
  upgradeSchema32To33,
  upgradeSchema33To34,
  upgradeSchema34To35,
  upgradeSchema35To36,
  upgradeSchema36To37,
  upgradeSchema37To38,
  upgradeSchema38To39,
  upgradeSchema39To40,
  upgradeSchema40To41,
  upgradeSchema41To42,
  upgradeSchema42To43,
  upgradeSchema43To44,
  upgradeSchema44To45,
  upgradeSchema45To46,
  upgradeSchema46To47,
  upgradeSchema47To48,
  upgradeSchema48To49,
} from "./previous-to-current.js";
import { repairBoundFormatOverrides } from "./transforms/bound-format-override.js";
import { repairMisdrawnReviewedBindings } from "./transforms/misdrawn-reviewed-binding.js";
import { repairUnmodelledReviewedSizes } from "./transforms/reviewed-size.js";
import { repairAmplifierPolaritySnapshots } from "./transforms/amplifier-polarity.js";
import { repairSupplyPinSnapshots } from "./transforms/supply-pins.js";
import { repairAdcBodySnapshots } from "./transforms/adc-body.js";
import { repairSymbolBodySnapshots } from "./transforms/symbol-body.js";
import { repairVocmPinSnapshots } from "./transforms/vocm-pin.js";
import { upgradeRetiredSymbolLibraryLock } from "./transforms/symbol-library-lock.js";
import { enforceLegacySchemaFeatureGates } from "./schema-version-gates.js";
import {
  AUTHORED_PIN_ORDER_FILE_VERSION,
  OLDEST_SUPPORTED_PROJECT_SCHEMA_VERSION,
} from "./version.js";
import { upgradeSchema49To50 } from "./transforms/simulation-folders.js";
import { upgradeSchema50To51 } from "./transforms/drafting-shape-paint.js";
import { upgradeSchema51To52 } from "./transforms/mirror-directions.js";
import { upgradeSchema52To53 } from "./transforms/rotation-steps.js";
import { upgradeSchema53To54 } from "./transforms/parameter-annotations.js";
import { upgradeSchema54To55 } from "./transforms/arrow-end-styles.js";
import { upgradeSchema55To56 } from "./transforms/route-line-style.js";
import { upgradeSchema56To57 } from "./transforms/power-rail-terminals.js";
import {
  CURRENT_PROJECT_FILE_VERSION,
  MAX_READABLE_PROJECT_FILE_VERSION,
  decodeProjectFile,
} from "./owned-project-file.js";

/**
 * One upgrade step per historical version, oldest first: entry N carries a
 * Project from schemaVersion OLDEST + N to OLDEST + N + 1. A file loads by
 * running every step from its own version to the current one, so the whole
 * window stays honest as long as this chain stays contiguous.
 */
const UPGRADE_CHAIN: ReadonlyArray<
  (raw: Record<string, unknown>) => Record<string, unknown>
> = [
  upgradeSchema24To25,
  upgradeSchema25To26,
  upgradeSchema26To27,
  upgradeSchema27To28,
  upgradeSchema28To29,
  upgradeSchema29To30,
  upgradeSchema30To31,
  upgradeSchema31To32,
  upgradeSchema32To33,
  upgradeSchema33To34,
  upgradeSchema34To35,
  upgradeSchema35To36,
  upgradeSchema36To37,
  upgradeSchema37To38,
  upgradeSchema38To39,
  upgradeSchema39To40,
  upgradeSchema40To41,
  upgradeSchema41To42,
  upgradeSchema42To43,
  upgradeSchema43To44,
  upgradeSchema44To45,
  upgradeSchema45To46,
  upgradeSchema46To47,
  upgradeSchema47To48,
  upgradeSchema48To49,
  upgradeSchema49To50,
  upgradeSchema50To51,
  upgradeSchema51To52,
  upgradeSchema52To53,
  upgradeSchema53To54,
  upgradeSchema54To55,
  upgradeSchema55To56,
  upgradeSchema56To57,
  (raw) => ({ ...raw, schemaVersion: 58 }),
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const checkedReadSnapshots = new WeakSet<CircuitProject>();

export function tryValidateProject(input: unknown): ProjectLoadResult {
  return checkedProject(CircuitProjectSchema.safeParse(input));
}

/** Canonical read path; the model alone owns immutable validation provenance. */
export function validateProjectReadSnapshot(input: unknown): CircuitProject {
  if (
    typeof input === "object" &&
    input !== null &&
    checkedReadSnapshots.has(input as CircuitProject)
  ) {
    return input as CircuitProject;
  }
  const snapshot = validateProjectSnapshot(input);
  if (snapshot.success && checkedReadSnapshots.has(snapshot.data)) {
    return snapshot.data;
  }
  const result = checkedProject(snapshot);
  if (!result.ok) throw new ProjectFormatError(result.diagnostics);
  if (!result.migrated && isFrozenSnapshot(result.project)) {
    checkedReadSnapshots.add(result.project);
  }
  return result.project;
}

function checkedProject(
  result: ReturnType<typeof CircuitProjectSchema.safeParse>,
): ProjectLoadResult {
  if (!result.success)
    return {
      ok: false,
      diagnostics: result.error.issues.map((issue) => ({
        code: "INVALID_PROJECT" as const,
        message: issue.message,
        path: issue.path.map((segment) =>
          typeof segment === "symbol"
            ? (segment.description ?? "symbol")
            : segment,
        ),
      })),
    };
  const project = withExternalPassiveEndpoints(
    repairVocmPinSnapshots(
      repairAdcBodySnapshots(
        repairSupplyPinSnapshots(repairAmplifierPolaritySnapshots(result.data)),
      ),
    ),
    "symbol",
  );
  const modelDiagnostics = collectProjectModelSources(
    project,
    project.externalSubcircuitDefinitions.map((d) => d.id),
  ).diagnostics.filter((d) => d.severity === "error");
  if (modelDiagnostics.length)
    return {
      ok: false,
      diagnostics: modelDiagnostics.map((d) => ({
        code: "INVALID_PROJECT" as const,
        message: d.message,
        path: ["modelSources"],
      })),
    };
  return {
    ok: true,
    project,
    sourceSchemaVersion: CURRENT_MODEL_SCHEMA_VERSION,
    migrated: project !== result.data,
  };
}

export function validateProject(input: unknown): CircuitProject {
  const result = tryValidateProject(input);
  if (!result.ok) throw new ProjectFormatError(result.diagnostics);
  return result.project;
}

export function tryParseProjectWithMetadata(
  serialized: string,
  ownership: "detached" | "snapshot" = "detached",
): ProjectLoadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch (error) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "INVALID_JSON",
          message:
            error instanceof Error
              ? error.message
              : "Project is not valid JSON",
          path: [],
        },
      ],
    };
  }
  if (!isRecord(parsed) || !Number.isInteger(parsed.schemaVersion)) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "UNSUPPORTED_SCHEMA_VERSION",
          message: "Project schemaVersion must be an integer",
          path: ["schemaVersion"],
        },
      ],
    };
  }

  const sourceSchemaVersion = parsed.schemaVersion as number;
  const migrated = sourceSchemaVersion < CURRENT_PROJECT_FILE_VERSION;
  if (
    sourceSchemaVersion < OLDEST_SUPPORTED_PROJECT_SCHEMA_VERSION ||
    sourceSchemaVersion > MAX_READABLE_PROJECT_FILE_VERSION
  ) {
    return {
      ok: false,
      diagnostics: [
        {
          code: "UNSUPPORTED_SCHEMA_VERSION",
          message: `Project schemaVersion must be between ${OLDEST_SUPPORTED_PROJECT_SCHEMA_VERSION} and ${MAX_READABLE_PROJECT_FILE_VERSION}`,
          path: ["schemaVersion"],
        },
      ],
    };
  }

  let current: Record<string, unknown>;
  try {
    enforceLegacySchemaFeatureGates(parsed, sourceSchemaVersion);
    current = sourceSchemaVersion >= 59 ? decodeProjectFile(parsed) : parsed;
    for (
      let version = current.schemaVersion as number;
      version < CURRENT_MODEL_SCHEMA_VERSION;
      version += 1
    ) {
      current =
        UPGRADE_CHAIN[version - OLDEST_SUPPORTED_PROJECT_SCHEMA_VERSION]!(
          current,
        );
    }
  } catch (error) {
    if (error instanceof ProjectFormatError)
      return { ok: false, diagnostics: error.diagnostics };
    if (error instanceof ProjectMigrationError) {
      return {
        ok: false,
        diagnostics: [
          {
            code: "INVALID_PROJECT",
            message: error.message,
            path: [...error.path],
          },
        ],
      };
    }
    throw error;
  }
  // A bound format override is derived from the name it decorates. When the
  // two have drifted apart — #463 retired the leading-capital rule under
  // overrides already written and published — restore the text instead of
  // refusing the Project, because a file that will not open is, to its
  // author, a file that is gone.
  // SPICE invocation prefixes belong to export, never to file loading.
  current = repairBoundFormatOverrides(current);
  const relocked = upgradeRetiredSymbolLibraryLock(current);
  const lockMigrated = relocked !== current;
  current = relocked;
  // Before schema 92 the import reference selected positional port order.
  // Restore that interface once, even if the author later removes the reference.
  if (
    sourceSchemaVersion < AUTHORED_PIN_ORDER_FILE_VERSION &&
    Array.isArray(current.documents)
  )
    for (const document of current.documents)
      if (
        isRecord(document) &&
        document.importReference &&
        isRecord(document.netlist)
      )
        document.netlist.pinOrder = "authored";
  // Stage directly into a model-owned snapshot. Only that exact immutable
  // object can skip validation on install. Repairs that replace it cannot.
  const validated =
    ownership === "snapshot"
      ? checkedProject(validateProjectSnapshot(current))
      : tryValidateProject(current);
  if (!validated.ok) return validated;
  // A Var Cap bound to the SKY130 varactor (#1298) could be neither wired nor
  // exported; it opens as an ideal Var Cap. A repair the schema would refuse
  // leaves the Project as it was rather than refusing to open it.
  let project =
    sourceSchemaVersion < 82
      ? repairSymbolBodySnapshots(validated.project)
      : validated.project;
  const repaired = repairMisdrawnReviewedBindings(project);
  if (repaired !== project) {
    const checked = CircuitProjectSchema.safeParse(repaired);
    if (checked.success) project = checked.data;
  }
  // A 16 V part at a size SKY130 has no model for opens at a size it has,
  // changed as little as it can be (#1485).
  const resized = repairUnmodelledReviewedSizes(project);
  if (resized !== project) {
    const checked = CircuitProjectSchema.safeParse(resized);
    if (checked.success) project = checked.data;
  }
  const portable = restoreNativeOmission(project);
  const restoredOmission = portable !== project;
  project = portable;
  if (project.componentDefinitions) {
    const definitions = new Map(
      project.componentDefinitions.map((definition) => [
        definition.symbol.id,
        definition.symbol,
      ]),
    );
    for (const document of project.documents) {
      for (const instance of document.instances) {
        const definition = definitions.get(instance.symbolId);
        if (
          !definition ||
          (instance.symbolVariantId &&
            !definition.variants.some(
              (variant) => variant.id === instance.symbolVariantId,
            ))
        )
          return {
            ok: false,
            diagnostics: [
              {
                code: "INVALID_PROJECT",
                path: ["componentDefinitions"],
                message: `Missing included component definition or variant: ${instance.symbolId}${instance.symbolVariantId ? `/${instance.symbolVariantId}` : ""}`,
              },
            ],
          };
      }
      for (const object of document.drafting?.objects ?? []) {
        if (object.kind !== "floating-symbol") continue;
        if (!definitions.has(object.symbolId))
          return {
            ok: false,
            diagnostics: [
              {
                code: "INVALID_PROJECT",
                path: ["componentDefinitions"],
                message: `Missing included component definition or variant: ${object.symbolId}`,
              },
            ],
          };
      }
    }
  }
  return {
    ok: true,
    project,
    sourceSchemaVersion,
    migrated:
      migrated || lockMigrated || validated.migrated || restoredOmission,
  };
}

export function parseProjectWithMetadata(
  serialized: string,
): ProjectParseResult {
  const result = tryParseProjectWithMetadata(serialized);
  if (!result.ok) throw new ProjectFormatError(result.diagnostics);
  return result;
}

export function parseProject(serialized: string): CircuitProject {
  return parseProjectWithMetadata(serialized).project;
}

// Earlier captures stored only literal defaults. Recover a symbolic default
// while the exact library interface is available, before any override is cleared.
function restoreNativeOmission(project: CircuitProject): CircuitProject {
  let upgraded: CircuitProject | undefined;
  for (const [
    index,
    definition,
  ] of project.externalSubcircuitDefinitions.entries()) {
    if (definition.interfaceStatus !== "declared") continue;
    const binding = reviewedExternalDefinitionBinding(definition);
    if (!binding) continue;
    for (const [position, formal] of definition.formalParameters.entries()) {
      if (formal.optional || formal.defaultValue !== undefined) continue;
      const native = binding.parameters.find(
        (parameter) =>
          parameter.name.toLowerCase() === formal.name.toLowerCase(),
      );
      if (!native || !capturedExternalParameter(native).optional) continue;
      upgraded ??= structuredClone(project);
      const saved =
        upgraded.externalSubcircuitDefinitions[index]?.formalParameters[
          position
        ];
      if (saved) saved.optional = true;
    }
  }
  return upgraded ?? project;
}
