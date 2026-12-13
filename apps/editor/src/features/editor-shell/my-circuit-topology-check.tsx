import { useEffect, useRef, useState } from "react";
import type { CircuitProject } from "@icm/model";
import type { TopologyCorrespondence } from "@icm/netlist";
import type { MyCircuitTopologyMatchReport } from "../../my-circuit-duplicates";
import {
  myCircuitHref,
  myCircuitPreviewUrl,
  myCircuitSourceLabel,
} from "../../my-circuit-links";

export function topologyScorePercent(
  match: Pick<TopologyCorrespondence, "netlistMatch" | "similarity">,
): number {
  return Math.min(
    match.netlistMatch === "equal" ? 100 : 99,
    Math.round(match.similarity * 100),
  );
}

export function topologyNetlistMatchNote(
  netlistMatch: TopologyCorrespondence["netlistMatch"],
): string {
  if (netlistMatch === "equal") {
    return "Netlist matches, including models and parameters";
  }
  if (netlistMatch === "different") {
    return "Topology matches; netlist details differ";
  }
  return "Netlist equivalence not confirmed";
}

interface MyTopologySnapshot {
  readonly id: string;
  readonly topDocumentId: string;
  readonly name: string;
  readonly content: string;
}

export interface MyCircuitTopologyState {
  readonly report: MyCircuitTopologyMatchReport | null;
  readonly shown: MyCircuitTopologyMatchReport | null;
  readonly running: boolean;
  readonly failure: string | null;
  readonly snapshot: MyTopologySnapshot | null;
  readonly otherCell: boolean;
  readonly historical: boolean;
  readonly start: () => void;
  readonly stop: () => void;
}

export function useMyCircuitTopologyCheck({
  project,
  currentContent,
  excludeProjectId,
  excludeGalleryEntryId,
  createWorker,
}: {
  project: CircuitProject;
  currentContent: string;
  excludeProjectId: string | null;
  excludeGalleryEntryId: string | null;
  createWorker?: () => Worker;
}): MyCircuitTopologyState {
  const worker = useRef<Worker | null>(null);
  const [report, setReport] = useState<MyCircuitTopologyMatchReport | null>(
    null,
  );
  const [running, setRunning] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<MyTopologySnapshot | null>(null);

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
    setSnapshot({
      id: project.id,
      topDocumentId: project.topDocumentId,
      name: project.name,
      content: currentContent,
    });
    try {
      const next =
        createWorker?.() ??
        new Worker(
          new URL("../../gallery-duplicates.worker.ts", import.meta.url),
          { type: "module" },
        );
      worker.current = next;
      setRunning(true);
      next.onmessage = (event: MessageEvent<MyCircuitTopologyMatchReport>) => {
        if (worker.current !== next) return;
        setReport(event.data);
        if (event.data.complete || event.data.error) stop();
      };
      next.onerror = () => {
        stop();
        setFailure("Could not check your circuits. Try again.");
      };
      next.postMessage({
        type: "my-topology",
        project,
        excludeProjectId,
        excludeGalleryEntryId,
      });
    } catch {
      setFailure("Could not start your circuits check. Try again.");
    }
  };

  const otherCell =
    !!snapshot &&
    (snapshot.id !== project.id ||
      snapshot.topDocumentId !== project.topDocumentId);
  const historical =
    !!snapshot && (otherCell || snapshot.content !== currentContent);
  const shown = otherCell ? null : report;

  return {
    report,
    shown,
    running,
    failure,
    snapshot,
    otherCell,
    historical,
    start,
    stop,
  };
}

export function MyCircuitTopologyPanel({
  state,
}: {
  state: MyCircuitTopologyState;
}) {
  const {
    report,
    shown,
    running,
    failure,
    snapshot,
    otherCell,
    historical,
    start,
    stop,
  } = state;

  const exactCount =
    shown?.exactMatches ??
    shown?.matches.filter((match) => match.exact).length ??
    0;
  const cancelled =
    !running &&
    !!shown &&
    !shown.complete &&
    !shown.error &&
    !shown.sourceError;
  const hasBody = running || !!report || !!failure || !!snapshot;

  return (
    <div className="publish-my-duplicate-check">
      <div className="publish-my-duplicate-actions">
        <button
          type="button"
          className="publish-duplicate-button"
          data-testid="my-circuits-find-similar"
          onClick={start}
          disabled={running}
        >
          {shown ? "Check My Circuits Again" : "Check My Circuits"}
        </button>
        {running ? (
          <button
            type="button"
            className="publish-duplicate-cancel"
            onClick={stop}
          >
            Cancel
          </button>
        ) : null}
      </div>
      {hasBody ? (
        <div data-testid="my-circuits-topology-panel">
          {shown?.omittedMatches ? (
            <p
              className="publish-duplicate-message"
              data-testid="my-circuits-topology-omitted"
            >
              Showing the best {shown.matches.length} results;{" "}
              {shown.omittedMatches} lower-ranked results omitted.
            </p>
          ) : null}
          {shown?.limitedComparisons ? (
            <p
              className="publish-duplicate-message"
              data-testid="my-circuits-topology-limited"
            >
              {shown.limitedComparisons} comparisons reached the search budget.
              Unconfirmed results are not proof of a different topology.
            </p>
          ) : null}
          {snapshot && historical ? (
            <p
              className="publish-duplicate-message"
              data-testid="my-circuits-topology-snapshot"
            >
              {otherCell
                ? `The last personal check was for another Project or Cell, “${snapshot.name}”; its results are not shown here. Click Check My Circuits to check this Cell.`
                : `Canvas changed. Historical results use “${snapshot.name}” captured when you clicked Check My Circuits. Click Check My Circuits Again to check the current Cell.`}
            </p>
          ) : null}
          <span
            role="status"
            className="publish-duplicate-status"
            data-testid="my-circuits-topology-status"
          >
            {running
              ? `Comparing ${report?.scanned ?? 0}${report?.total != null ? ` / ${report.total}` : ""} of your circuits${otherCell && snapshot ? ` for “${snapshot.name}”` : ""}…`
              : cancelled
                ? `Scan cancelled (${shown.scanned}${shown.total != null ? ` / ${shown.total}` : ""} of your circuits checked).`
                : shown?.complete && !shown.sourceError
                  ? exactCount > 0
                    ? `${exactCount} exact topology ${exactCount === 1 ? "match" : "matches"} among your circuits; ${shown.comparable} checked.`
                    : shown.matches.length > 0
                      ? `No exact match among your circuits, ${shown.matches.length} close; ${shown.comparable} checked.`
                      : `No match among your ${shown.comparable} comparable circuits.`
                  : null}
          </span>
          {shown?.uncheckable ? (
            <p
              className="publish-duplicate-message"
              data-testid="my-circuits-topology-uncheckable"
            >
              {shown.uncheckable} of your circuits could not be fully compared.
            </p>
          ) : null}
          {failure ? (
            <p role="alert" className="publish-duplicate-message">
              {failure}
            </p>
          ) : null}
          {shown?.sourceError || shown?.error ? (
            <p
              role={historical ? undefined : "alert"}
              className="publish-duplicate-message"
            >
              {historical
                ? "Historical check only — not a current validation error: "
                : ""}
              {shown.sourceError ?? shown.error}
            </p>
          ) : null}
          {shown?.matches.length ? (
            <div
              className="publish-duplicate-results"
              data-testid="my-circuits-topology-results"
            >
              {shown.matches.map((match) => (
                <article
                  key={match.entry.key}
                  className="publish-duplicate-result"
                  data-exact={match.exact}
                >
                  <img
                    src={myCircuitPreviewUrl(match.entry)}
                    alt=""
                    loading="lazy"
                  />
                  <span>
                    <a
                      href={myCircuitHref(match.entry)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <strong>{match.entry.name}</strong>
                    </a>
                    <small>{myCircuitSourceLabel(match.entry)}</small>
                    <small>
                      {topologyScorePercent(match)}% match
                      {match.exact
                        ? " · Exact topology match"
                        : " · Partial structure"}
                    </small>
                    <small>
                      Structure {Math.round(match.structureSimilarity * 100)}% ·
                      Parameters/models{" "}
                      {Math.round(match.parameterSimilarity * 100)}%
                    </small>
                    <small>
                      {match.matchedDevices}/{match.sourceDevices} source
                      devices correspond to {match.matchedDevices}/
                      {match.targetDevices} saved devices
                    </small>
                    {match.limited ? (
                      <small>
                        Search limit reached; shown pairs are verified, coverage
                        may be incomplete.
                      </small>
                    ) : null}
                    {match.exact ? (
                      <small>
                        {topologyNetlistMatchNote(match.netlistMatch)}
                      </small>
                    ) : null}
                  </span>
                </article>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
