import { useEffect, useMemo, useState } from "react";

import { ReviewSpice } from "./review-spice";
import type { ReviewAnchor } from "../review-queue";
import { matchDevices, netlistDevices } from "../netlist-match";

/** A netlist as it loads: its text, or why there is none. */
interface LoadedNetlist {
  text: string | null;
  /** False when `text` is a message rather than a netlist. */
  ok: boolean;
  failed?: true;
  /** Each device's first line and its instance in our drawing (ours only). */
  places?: { line: number; instanceId: string }[];
  /** Our drawing's Project Code, for the layout checks (ours only). */
  project?: string;
}

const LOADING_NETLIST: LoadedNetlist = { text: null, ok: false };
const FAILED_NETLIST: LoadedNetlist = {
  text: "The netlist could not be loaded.",
  ok: false,
  failed: true,
};

/** Load one side's SPICE netlist for the selected drawing. */
export function useNetlistText(
  url: string | null,
  read: (payload: {
    sourceNetlist?: string;
    netlist?: {
      text?: string;
      instances?: { line: number; instanceId: string }[];
    } | null;
  }) => string | undefined,
  empty: string,
  fetchLike: typeof fetch,
  expectedRevision?: string,
) {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{
    url: string;
    attempt: number;
    netlist: LoadedNetlist;
  } | null>(null);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchLike(url, { credentials: "same-origin", priority: "low", signal })
      .then(async (response): Promise<LoadedNetlist> => {
        if (response.status === 429)
          return {
            text: "Today's circuit opens are used up; the netlist returns tomorrow.",
            ok: false,
            failed: true,
          };
        if (!response.ok) return FAILED_NETLIST;
        const payload = (await response.json()) as Parameters<
          typeof read
        >[0] & {
          projectText?: unknown;
          entry?: { previewRevision?: string };
        };
        const actualRevision = payload.entry?.previewRevision;
        if (
          expectedRevision &&
          actualRevision &&
          actualRevision !== expectedRevision
        )
          return {
            ...FAILED_NETLIST,
            text: "The netlist belongs to a different version.",
          };
        const text = read(payload) ?? "";
        if (!text.trim()) return { text: empty, ok: false };
        const places = payload.netlist?.instances;
        return {
          text,
          ok: true,
          ...(places ? { places } : {}),
          ...(typeof payload.projectText === "string"
            ? { project: payload.projectText }
            : {}),
        };
      })
      .catch(() => FAILED_NETLIST)
      .then((netlist) => {
        if (!signal.aborted) setLoaded({ url, attempt, netlist });
      });
    return () => controller.abort();
    // `read` and `empty` belong to the caller's one call site per side.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, expectedRevision, attempt, fetchLike]);
  return {
    netlist:
      loaded?.url === url && loaded.attempt === attempt
        ? loaded.netlist
        : LOADING_NETLIST,
    retry: () => setAttempt((previous) => previous + 1),
  };
}

type Side = "source" | "canvas";
type Row = { line: number; name: string };
export type ReviewNetlistRow = { side: Side; line: number };
export type ReviewDeviceLocation = ReviewNetlistRow | { instanceId: string };

export interface RowFeedbackPin {
  id: string;
  label: number;
  tone: "issue" | "comment";
  on: boolean;
}

export interface LocatedRows {
  source: Row | undefined;
  canvas: Row | undefined;
  instanceId: string | undefined;
}

/** Locate the rows by connectivity, and Canvas devices by the export's line map. */
export function useNetlistLocations(
  theirs: LoadedNetlist | null,
  ours: LoadedNetlist,
) {
  const sourceText = theirs?.ok ? theirs.text : null;
  const canvasText = ours.ok ? ours.text : null;
  const places = ours.places;
  return useMemo(() => {
    const source = sourceText ? netlistDevices(sourceText) : [];
    const canvas = canvasText ? netlistDevices(canvasText) : [];
    const rows = {
      source: new Map<number, Row>(source.map((row) => [row.line, row])),
      canvas: new Map<number, Row>(canvas.map((row) => [row.line, row])),
    };
    const lines = canvasText?.split("\n") ?? [];
    const instanceIds = new Map<number, string>();
    const instanceLines = new Map<string, number>();
    for (const { line, instanceId } of places ?? []) {
      const name = lines[line]?.trim().split(/\s/u, 1)[0];
      if (!name) continue;
      instanceIds.set(line, instanceId);
      if (!instanceLines.has(instanceId)) instanceLines.set(instanceId, line);
      if (!rows.canvas.has(line)) rows.canvas.set(line, { line, name });
    }
    const sourceByName = new Map(source.map((row) => [row.name, row]));
    const sourceByInstance = new Map<string, Row | null>();
    for (const row of source) {
      const key = row.name.toLowerCase();
      sourceByInstance.set(key, sourceByInstance.has(key) ? null : row);
    }
    const canvasByName = new Map(canvas.map((row) => [row.name, row]));
    const pairs =
      source.length && canvas.length
        ? matchDevices(source, canvas)
        : new Map<string, string>();
    const sourceNameByCanvasName = new Map(
      [...pairs].map(([sourceName, canvasName]) => [canvasName, sourceName]),
    );

    return {
      rows,
      sourceRow: (name: string) => sourceByInstance.get(name.toLowerCase()),
      attachment(
        location: ReviewDeviceLocation,
      ): Extract<ReviewAnchor, { kind: "device" }> | null {
        if ("side" in location && location.side === "source") {
          const name = rows.source.get(location.line)?.name;
          return name && sourceByInstance.get(name.toLowerCase())
            ? { kind: "device", side: "original", instanceId: name, name }
            : null;
        }
        const { instanceId, canvas } = this.locate(location);
        return instanceId
          ? {
              kind: "device",
              side: "redraw",
              instanceId,
              name: canvas?.name ?? instanceId,
            }
          : null;
      },
      locate(location: ReviewDeviceLocation): LocatedRows {
        if ("side" in location && location.side === "source") {
          const sourceRow = rows.source.get(location.line);
          const canvasRow =
            sourceRow && canvasByName.get(pairs.get(sourceRow.name) ?? "");
          return {
            source: sourceRow,
            canvas: canvasRow,
            instanceId: canvasRow && instanceIds.get(canvasRow.line),
          };
        }
        const line =
          "instanceId" in location
            ? instanceLines.get(location.instanceId)
            : location.line;
        const canvasRow =
          line === undefined ? undefined : rows.canvas.get(line);
        return {
          canvas: canvasRow,
          source:
            canvasRow &&
            canvasByName.get(canvasRow.name)?.line === canvasRow.line
              ? sourceByName.get(
                  sourceNameByCanvasName.get(canvasRow.name) ?? "",
                )
              : undefined,
          instanceId:
            "instanceId" in location
              ? location.instanceId
              : canvasRow && instanceIds.get(canvasRow.line),
        };
      },
    };
  }, [sourceText, canvasText, places]);
}

/** The available netlists, with independently selectable rows and feedback markers. */
export function NetlistPair({
  theirs,
  ours,
  retry,
  locations,
  selection,
  draft,
  onPick,
  pins,
  onFeedback,
}: {
  theirs: LoadedNetlist | null;
  ours: LoadedNetlist;
  retry: (side: Side) => void;
  locations: ReturnType<typeof useNetlistLocations>;
  selection: LocatedRows | null;
  draft: ReviewDeviceLocation | null;
  onPick: (row: ReviewNetlistRow) => void;
  pins: Readonly<Record<Side, ReadonlyMap<number, readonly RowFeedbackPin[]>>>;
  onFeedback: (id: string) => void;
}) {
  const render = (side: Side, loaded: LoadedNetlist) => {
    const title = (side === "source" ? "Source" : "Canvas") + " SPICE netlist";
    if (loaded.ok && loaded.text !== null)
      return (
        <ReviewSpice
          title={title}
          text={loaded.text}
          draftLine={
            !draft
              ? undefined
              : "side" in draft
                ? draft.side === side
                  ? draft.line
                  : undefined
                : side === "canvas"
                  ? locations.locate(draft).canvas?.line
                  : undefined
          }
          side={side}
          devices={locations.rows[side]}
          selection={selection}
          pins={pins[side]}
          onPick={onPick}
          onFeedback={onFeedback}
        />
      );
    return (
      <section className="review-netlist-side" aria-label={title}>
        <h5>{title}</h5>
        {status(side, loaded)}
      </section>
    );
  };
  const status = (side: Side, loaded: LoadedNetlist) => {
    if (loaded.text === null)
      return <pre className="review-netlist">Loading the netlist…</pre>;
    if (loaded.failed)
      return (
        <div className="review-netlist review-netlist-failed">
          <div role="status">{loaded.text}</div>
          <button
            type="button"
            aria-label={
              side === "source"
                ? "Retry source netlist"
                : "Retry Canvas netlist"
            }
            onClick={() => retry(side)}
          >
            Retry
          </button>
        </div>
      );
    return <pre className="review-netlist">{loaded.text}</pre>;
  };

  const sourceRow = selection?.source;
  const canvasRow = selection?.canvas;
  let pairing: string | null = null;
  if (sourceRow && canvasRow) {
    pairing =
      sourceRow.name + " in the source is " + canvasRow.name + " in Canvas.";
  } else if (sourceRow && ours.ok) {
    pairing =
      "No known match for " + sourceRow.name + " in the Canvas SPICE netlist.";
  } else if (canvasRow && theirs?.ok) {
    pairing =
      "No known match for " + canvasRow.name + " in the source SPICE netlist.";
  } else if (selection?.instanceId && ours.ok && !canvasRow) {
    pairing = "This device has no linked Canvas SPICE row.";
  }

  return (
    <div className={theirs ? "review-netlists" : "review-netlists single"}>
      {pairing ? (
        <p
          className="review-netlist-pairing"
          role="status"
          data-testid="netlist-pairing"
        >
          {pairing}
        </p>
      ) : null}
      {theirs ? render("source", theirs) : null}
      {render("canvas", ours)}
    </div>
  );
}
