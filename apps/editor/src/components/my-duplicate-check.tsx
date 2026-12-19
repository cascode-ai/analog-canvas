import { useCallback, useEffect, useRef, useState } from "react";
import { dateTimeLabel } from "../date-label";
import { ACCOUNT_CHANGED_EVENT, readSignedInAccount } from "./account";
import type {
  DuplicateReturn,
  MyCircuitDuplicateReport,
} from "../my-circuit-duplicates";
import {
  myCircuitHref,
  myCircuitPreviewUrl,
  myCircuitSourceLabel,
} from "../my-circuit-links";

function remember(resume?: DuplicateReturn) {
  try {
    history.replaceState({ ...history.state, duplicateReturn: resume }, "");
  } catch {
    // A full or inaccessible history must not block a new scan or navigation.
  }
}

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

  const start = useCallback(
    (resume?: DuplicateReturn) => {
      if (!resume) remember();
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
        next.onmessage = (
          event: MessageEvent<MyCircuitDuplicateReport | { failure: string }>,
        ) => {
          if (worker.current !== next) return;
          if ("failure" in event.data) {
            stop();
            remember();
            setFailure(event.data.failure);
            return;
          }
          if (event.data.resume && event.data.resume.expires <= Date.now()) {
            stop();
            remember();
            setFailure("Check your circuits again.");
            return;
          }
          setReport(event.data);
          if (event.data.complete || event.data.error) stop();
        };
        next.onerror = () => {
          stop();
          setFailure("Could not run the duplicate check. Try again.");
        };
        next.postMessage({ type: "my-duplicates", resume });
      } catch {
        setFailure("Could not start the duplicate check. Try again.");
      }
    },
    [createWorker],
  );

  useEffect(() => {
    function clear() {
      stop();
      setReport(null);
      setFailure(null);
    }
    function changed() {
      clear();
      remember();
    }
    function restore() {
      const saved = history.state?.duplicateReturn as
        DuplicateReturn | undefined;
      if (!saved) return;
      if (saved.expires > Date.now()) start(saved);
      else changed();
    }
    function returned(event: PageTransitionEvent) {
      if (event.persisted) restore();
    }
    restore();
    window.addEventListener("pagehide", clear);
    window.addEventListener("pageshow", returned);
    window.addEventListener(ACCOUNT_CHANGED_EVENT, changed);
    return () => {
      stop();
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("pageshow", returned);
      window.removeEventListener(ACCOUNT_CHANGED_EVENT, changed);
    };
  }, [start]);

  const resume = report?.resume;
  useEffect(() => {
    if (!resume) return;
    remember(resume);
    if (resume.focus) {
      const link = Array.from(
        document.querySelectorAll<HTMLAnchorElement>("[data-duplicate-key]"),
      ).find((a) => a.dataset.duplicateKey === resume.focus);
      link?.focus();
    }
    let active = true;
    function expire() {
      if (!active) return;
      remember();
      setReport(null);
      setFailure("Check your circuits again.");
    }
    const timer = window.setTimeout(expire, resume.expires - Date.now());
    const verify = () =>
      void readSignedInAccount().then((id) => {
        if (id !== resume.account) expire();
      });
    window.addEventListener("focus", verify);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("focus", verify);
    };
  }, [resume]);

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
          onClick={() => start()}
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
            : report?.restored
              ? report.restored === "changed"
                ? "Your circuits changed. Showing remaining matches from your previous scan."
                : "Previous scan results."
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
            {report.restored ? (
              "These circuits matched at the time of the scan. Check again to include new or changed circuits."
            ) : report.groups.length > 0 ? (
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
                {group.length}{" "}
                {report.restored ? "previous matches" : "matching circuits"} —{" "}
                {group[0]?.name}
              </summary>
              <div className="gallery-duplicate-circuits">
                {group.map((item) => (
                  <div
                    key={item.key}
                    className="gallery-duplicate-circuit"
                    data-testid={`my-duplicate-item-${item.kind}-${item.id}`}
                  >
                    <a
                      href={myCircuitHref(item)}
                      data-duplicate-key={item.key}
                      onClick={() => {
                        if (resume) remember({ ...resume, focus: item.key });
                      }}
                    >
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
