import type { SimulationSourceGraph } from "@icm/netlist";
import type { ExecutionInput } from "./executor.js";
import type { DeviceImplementation } from "./profile-models.js";
import type { Capabilities } from "./contract.js";

import { isSpiceAnalysis } from "@icm/spice";

/** Preparation describes the reference experiment for a master and corner.
 * A user's own operating point or circuit still needs its own measurements. */
export function modelQualification(
  profile: Capabilities["profiles"][number],
  graph: SimulationSourceGraph,
  implementations: DeviceImplementation[],
  environmentCorner: string | undefined,
  dependencies: NonNullable<ExecutionInput["dependencies"]>,
) {
  const analyses = new Set<string>();
  for (const { statement } of graph.statements) {
    if (statement.kind === "directive" && statement.category === "analysis")
      analyses.add(statement.name.toLowerCase().replace(/^\./u, ""));
    if (
      statement.kind === "control_command" &&
      isSpiceAnalysis(statement.command)
    )
      analyses.add(statement.command.toLowerCase());
  }
  const runtime = profile.modelRuntime;
  const packages = dependencies.map((dependency) => ({
    ...dependency,
    sections: [
      ...new Set(
        graph.includes.flatMap((load) =>
          load.target === dependency.mountPath && load.section
            ? [load.section]
            : [],
        ),
      ),
    ],
  }));
  const sectionsById = new Map(packages.map((pkg) => [pkg.id, pkg.sections]));
  const unique = new Map(
    implementations.map((impl) => [
      JSON.stringify([
        impl.source,
        impl.libraryId,
        impl.master.toLowerCase(),
        impl.participation,
      ]),
      impl,
    ]),
  );
  const devices = [...unique.values()].flatMap((device) =>
    [...(analyses.size ? analyses : ["unknown"])].map((analysis) => {
      const sections = device.packageId
        ? sectionsById.get(device.packageId)
        : undefined;
      const corner = sections
        ? sections.length === 1
          ? sections[0]
          : undefined
        : environmentCorner;
      const references =
        device.source === "profile" &&
        !device.participation &&
        runtime &&
        device.libraryId === runtime.libraryId &&
        device.packageId === runtime.dependencyId
          ? runtime.references.filter(
              (ref) =>
                ref.master.toLowerCase() === device.master.toLowerCase() &&
                ref.analyses.includes(analysis) &&
                corner !== undefined &&
                ref.corners.includes(corner),
            )
          : [];
      return {
        ...device,
        analysis,
        corner,
        status:
          device.participation === "inactive"
            ? "inactive"
            : references.length
              ? "reference-tested"
              : "unverified",
        references,
      };
    }),
  );
  const { references: _references, ...environment } = runtime ?? {};
  return { profileId: profile.id, ...environment, packages, devices };
}
