import { useMemo, useState } from "react";
import type { CircuitProject } from "@icm/model";
import {
  createDesignNetlistExport,
  type NetlistFormat,
  type NetlistNamingProfile,
} from "@icm/netlist";
import { netlistModelInclude } from "./netlist-process";
import type { NetlistExportProfile } from "./netlist-process-presets";

/** The Netlist panel and the Bulk inspector read the same printed revision. */
export function useLiveNetlistExport(
  project: CircuitProject,
  {
    enabled,
    configurationError,
    format,
    namingProfile,
    rootDocumentId,
    rnl,
    models,
  }: {
    enabled: boolean;
    configurationError: string | null;
    format: NetlistFormat;
    namingProfile: NetlistNamingProfile;
    rootDocumentId: string | undefined;
    rnl: boolean;
    models: NetlistExportProfile["models"];
  },
) {
  const [compileRevision, setCompileRevision] = useState(0);
  const result = useMemo(
    () =>
      !enabled || configurationError
        ? null
        : createDesignNetlistExport(project, {
            format,
            namingProfile,
            includeLocations: true,
            includeNodeLocations: !rnl,
            ...(rootDocumentId ? { rootDocumentId } : {}),
            ...(rnl
              ? {}
              : { modelInclude: netlistModelInclude(project, format, models) }),
          }),
    [
      project,
      enabled,
      configurationError,
      format,
      namingProfile,
      rootDocumentId,
      compileRevision,
      rnl,
      models,
    ],
  );
  return {
    result,
    refresh: () => setCompileRevision((revision) => revision + 1),
  };
}
