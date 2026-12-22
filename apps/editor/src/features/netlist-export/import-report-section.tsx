import { useLayoutEffect, useRef } from "react";

import type { ImportReport, ImportReportLine } from "./import-report";

/** Lines shown before the rest folds, and the most a fold draws. */
const SHOWN = 8;
const DRAWN = 200;

const Lines = ({ lines }: { lines: readonly ImportReportLine[] }) => (
  <ul>
    {lines.map(({ severity, text, at }, index) => (
      <li key={index} data-severity={severity}>
        {at ? <code>{at}</code> : null} {text}
      </li>
    ))}
  </ul>
);

function Folded({
  summary,
  lines,
}: {
  summary: string;
  lines: readonly ImportReportLine[];
}) {
  return (
    <details>
      <summary>{summary}</summary>
      <Lines lines={lines.slice(0, DRAWN)} />
      {lines.length > DRAWN ? <p>and {lines.length - DRAWN} more</p> : null}
    </details>
  );
}

const counted = (count: number, noun: string) =>
  count ? [`${count} ${noun}${count === 1 ? "" : "s"}`] : [];

/** Reports already brought into view: opening Properties again scrolls nothing. */
const shown = new WeakSet<ImportReport>();

/** What the last import said, until another Project replaces it. */
export function ImportReportSection({ report }: { report: ImportReport }) {
  const { findings, keptOut } = report;
  const count = (severity: ImportReportLine["severity"]) =>
    findings.filter((line) => line.severity === severity).length;
  const section = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (shown.has(report)) return;
    shown.add(report);
    section.current?.scrollIntoView({ block: "nearest" });
  }, [report]);
  return (
    <section
      ref={section}
      className="import-report"
      aria-label="Import report"
      data-testid="import-report"
    >
      <h2>Import report</h2>
      <p>
        {[
          report.entryPath,
          ...counted(count("error"), "error"),
          ...counted(count("warning"), "warning"),
        ].join(" · ")}
      </p>
      {findings.length ? <Lines lines={findings.slice(0, SHOWN)} /> : null}
      {findings.length > SHOWN ? (
        <Folded
          summary={`${findings.length - SHOWN} more`}
          lines={findings.slice(SHOWN)}
        />
      ) : null}
      {keptOut.length ? (
        <Folded
          summary={`Kept out of the drawing: ${counted(keptOut.length, "statement")[0]}`}
          lines={keptOut}
        />
      ) : null}
    </section>
  );
}
