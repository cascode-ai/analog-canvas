import { useEffect, useRef, useState } from "react";
import { dateTimeLabel } from "../date-label";
import type { MyCircuitDuplicateReport } from "../my-circuit-duplicates";
import {
  myCircuitHref,
  myCircuitPreviewUrl,
  myCircuitSourceLabel,
} from "../my-circuit-links";

export function MyDuplicateCheck({
  createWorker,
}: {
  /** Override for tests; production opens the dedicated duplicate-scan Worker. */
  createWorker?: () => Worker;
}) {
  const worker = useRef<Worker | null>(null);
  const [report, setReport] = useState<MyCircuitDuplicateReport | null>(null);
  const [running, setRunning] = useState(false);
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const stop = () => {
    worker.current?.terminate();
    worker.current = null;
    setRunning(false);
  };

  useEffect(() => () => stop(), []);

  const start = () => {
    stop();
    setReport(null);
    setFailure(null);
    setOpen(true);
    try {
      const next =
        createWorker?.() ??
        new Worker(
          new URL("../gallery-duplicates.worker.ts", import.meta.url),
          { type: "module" },
        );
      worker.current = next;
      setRunning(true);
      next.onmessage = (event: MessageEvent<MyCircuitDuplicateReport>) => {
        if (worker.current !== next) return;
        setReport(event.data);
        if (event.data.complete || event.data.error) stop();
      };
      next.onerror = () => {
        stop();
        setFailure("Could not run the duplicate check. Try again.");
      };
      next.postMessage({ type: "my-duplicates" });
    } catch {
      setFailure("Could not start the duplicate check. Try again.");
    }
  };

  const duplicates =
    report?.groups.reduce((sum, group) => sum + group.length - 1, 0) ?? 0;
  const grouped =
    report?.groups.reduce((sum, group) => sum + group.length, 0) ?? 0;

  return (
    <section
      className="gallery-duplicates"
      aria-label="Personal circuit duplicate check"
      data-testid="my-duplicates"
    >
      <div className="gallery-duplicates-actions">
        <button
          type="button"
          className="gallery-tag-option"
          onClick={start}
          disabled={running}
          data-testid="my-check-duplicates"
        >
          {report
            ? "Check my circuits again"
            : "Check my circuits for duplicates"}
        </button>
        {running ? (
          <button type="button" className="gallery-tag-option" onClick={stop}>
            Cancel
          </button>
        ) : null}
        {report ? (
          <button
            type="button"
            className="gallery-tag-option"
            onClick={() => setOpen((value) => !value)}
          >
            {open ? "Hide results" : "Show results"}
          </button>
        ) : null}
        <span role="status" data-testid="my-duplicates-status">
          {running
            ? `Checking your circuits… ${report?.scanned ?? 0}${report?.total != null ? `/${report.total}` : ""}`
            : report
              ? `${report.complete ? "Scan finished" : "Partial scan"}: ${report.scanned} of your circuits checked · ${duplicates} extra ${duplicates === 1 ? "copy" : "copies"} in ${report.groups.length} ${report.groups.length === 1 ? "group" : "groups"} · ${report.uncheckable.length} unable to compare`
              : null}
        </span>
      </div>
      {failure || report?.error ? (
        <p role="alert" data-testid="my-duplicates-error">
          {failure ?? report?.error}
        </p>
      ) : null}
      {open && report ? (
        <div
          className="gallery-duplicates-results"
          data-testid="my-duplicates-results"
        >
          <p>
            {report.groups.length > 0 ? (
              <>
                {grouped} of your circuits share an identical netlist (
                {duplicates} extra {duplicates === 1 ? "copy" : "copies"}). Open
                any circuit below to review or clean up.
              </>
            ) : (
              <>
                No duplicates found among {report.comparable} comparable
                circuits you drew.
              </>
            )}
          </p>
          {report.groups.map((group) => (
            <details
              key={group.map((item) => item.key).join(",")}
              open
              className="gallery-duplicate-group"
            >
              <summary>
                {group.length} matching circuits — {group[0]?.name}
              </summary>
              <div className="gallery-duplicate-circuits">
                {group.map((item) => (
                  <div
                    key={item.key}
                    className="gallery-duplicate-circuit"
                    data-testid={`my-duplicate-item-${item.kind}-${item.id}`}
                  >
                    <a href={myCircuitHref(item)}>
                      <img
                        src={myCircuitPreviewUrl(item)}
                        alt={`Preview of ${item.name}`}
                        loading="lazy"
                      />
                      <span>{item.name}</span>
                      <small>
                        {myCircuitSourceLabel(item)} ·{" "}
                        {dateTimeLabel(item.date)}
                      </small>
                    </a>
                  </div>
                ))}
              </div>
            </details>
          ))}
          {report.uncheckable.length > 0 ? (
            <details className="gallery-duplicate-group">
              <summary>{report.uncheckable.length} unable to compare</summary>
              <ul>
                {report.uncheckable.map(({ item, reason }) => (
                  <li key={item.key}>
                    <a href={myCircuitHref(item)}>{item.name}</a> (
                    {myCircuitSourceLabel(item)}) — {reason}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
