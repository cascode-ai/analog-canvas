import type { SpiceDiagnostic, StatementLedger } from "@icm/spice";

import type { CompiledNetlistSources } from "./netlist-source-import";

export interface ImportReportLine {
  severity: SpiceDiagnostic["severity"];
  text: string;
  /** `file:line` where the source has one. */
  at?: string;
}

/** What an import has to tell the reader, worst first. */
export interface ImportReport {
  entryPath: string;
  findings: ImportReportLine[];
  /** Statements read but outside the drawing, such as analyses. */
  keptOut: ImportReportLine[];
}

const SEVERITIES = ["error", "warning", "info"] as const;
/** Kept out of every drawing: saying so tells the reader nothing. */
const UNREMARKABLE = new Set(["title", "end", "dialect switch"]);

/**
 * The report of one import: its findings with their places in the files the
 * user chose, then the statements the drawing leaves out. A statement that
 * went unread without a finding of its own is named here.
 */
export function buildImportReport(
  entryPath: string,
  diagnostics: readonly SpiceDiagnostic[],
  source: Pick<CompiledNetlistSources, "compiled" | "prepared"> | undefined,
  ledger: StatementLedger | undefined,
): ImportReport {
  const paths = new Map(
    source?.compiled?.bundle.files.map(({ id, path }) => [id, path]),
  );
  const findings = diagnostics
    .filter(({ code }) => code !== "SPICE_IMPORT_COVERAGE")
    .map(({ severity, message: said, sourceRef }): ImportReportLine => {
      const message = said.replace(/^Statement preserved as opaque: /u, "");
      const path = sourceRef && paths.get(sourceRef.fileId);
      if (path) {
        const line = sourceRef.start.line;
        const place = source?.prepared?.originalLocation(path, line) ?? {
          path,
          line,
        };
        return { severity, text: message, at: `${place.path}:${place.line}` };
      }
      // The Spectre conversion states the place in its message.
      const stated = /^(\S+:\d+): ([\s\S]+)$/u.exec(message);
      return stated
        ? { severity, text: stated[2]!, at: stated[1]! }
        : { severity, text: message };
    });
  const placed = new Set(findings.map(({ at }) => at));
  const entries = ledger?.entries ?? [];
  for (const { fate, path, line, text } of entries)
    if (
      (fate === "unresolved" || fate === "unknown") &&
      !placed.has(`${path}:${line}`)
    )
      findings.push({
        severity: "warning",
        text: `Not read: ${text}`,
        at: `${path}:${line}`,
      });
  return {
    entryPath,
    findings: findings.sort(
      (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
    ),
    keptOut: entries
      .filter(
        ({ fate, reason }) =>
          fate === "preserved" && !UNREMARKABLE.has(reason ?? ""),
      )
      .map(({ path, line, text }) => ({
        severity: "info",
        text,
        at: `${path}:${line}`,
      })),
  };
}
