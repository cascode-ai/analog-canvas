import { useEffect, useState } from "react";
import type { AgentGalleryEntryRead } from "@icm/agent-adapter";
import {
  galleryCardReading,
  galleryCardReadingValue,
} from "../gallery-card-reading";
import type { GalleryFeedEntry } from "../gallery-client";

type Report = NonNullable<AgentGalleryEntryRead["measurement"]>;
export function useOpenedMeasurement(entry?: GalleryFeedEntry) {
  const [data, setData] = useState<{
    report?: Report;
    simVerified: boolean;
    entry: GalleryFeedEntry;
    revision?: string | undefined;
  }>();

  useEffect(() => {
    if (
      !entry ||
      (!entry.publicSimulation &&
        !entry.card?.metrics.length &&
        !entry.simVerified)
    )
      return;
    const abort = new AbortController();
    setData(undefined);

    void fetch(
      "/api/gallery/" + encodeURIComponent(entry.id) + "?publicCard=1",
      { cache: "no-store", credentials: "omit", signal: abort.signal },
    )
      .then(async (response) => {
        if (!response.ok) return;
        const result = await response.json();
        if (
          !abort.signal.aborted &&
          result.status === "public" &&
          result.entry?.id === entry.id &&
          result.entry.previewRevision === entry.previewRevision
        )
          setData({
            entry,
            simVerified: result.entry.simVerified === true,
            report: result.measurement,
            revision: result.entry.revisionId,
          });
      })
      .catch(() => {});
    return () => abort.abort();
  }, [entry]);
  return data?.entry === entry ? data : undefined;
}

/** One reading as people read it, the same way on the wall and here. */
const shownReading = (reading: { label: string; value: string }) => {
  const { label, value } = galleryCardReading(reading);
  return { label, value: galleryCardReadingValue(value) };
};

/**
 * The saved test under a circuit's own figures. The wall's figures stay the
 * opened card's, so the summary names only what they leave out, and every
 * failed reading; with nothing to add it is the test's source and status.
 */
export function GalleryMeasurement({
  data,
}: {
  data: NonNullable<ReturnType<typeof useOpenedMeasurement>>;
}) {
  const [expanded, setExpanded] = useState(false);
  const { report, revision, entry } = data;
  if (!report) return null;
  const { source, folderId, folderName, binding, readings } = report;
  // The description's own figures are the card's; nothing is left to add.
  if (entry.card && !folderId) return null;
  const onCard = new Set(
    entry.card
      ? entry.cardReadings?.map((reading) => {
          const { label, value } = shownReading(reading);
          return `${label} ${value}`;
        })
      : [],
  );
  const summary = readings
    .filter((reading) => {
      const { label, value } = shownReading(reading);
      const failed =
        reading.judgment === "failed" || reading.revised?.judgment === "failed";
      return failed || !onCard.has(`${label} ${value}`);
    })
    .slice(0, 2);
  const conditions = [
    ...report.conditions,
    ...(readings[0]?.conditions ?? []),
  ].filter((condition) => !entry.card?.conditions.includes(condition));
  const url =
    revision && folderId && binding
      ? "/editor?" +
        new URLSearchParams({
          branchTests: entry.id,
          revision,
          folderId,
          binding,
        })
      : null;
  return (
    <span className="gallery-measurement">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {summary.length > 0 && (
          <span className="gallery-measurement-readings">
            {summary.map((r, i) => {
              const { label, value } = galleryCardReading(r);
              return (
                <span key={i}>
                  {label}{" "}
                  <strong>
                    {r.actual != null ? galleryCardReadingValue(value) : value}
                  </strong>{" "}
                </span>
              );
            })}
          </span>
        )}
        <span>
          {source} {report.status && " · Original test " + report.status}{" "}
          {report.applicability === "reassessed" && " · Limits revised"}{" "}
          {expanded ? "▴" : "▾"}
        </span>
        {conditions.length > 0 && (
          <span className="gallery-measurement-conditions">
            {conditions.join(" · ")}
          </span>
        )}
      </button>
      {expanded && (
        <span className="gallery-measurement-detail">
          <strong>{folderName ?? "From description"}</strong>
          {revision && folderId && (
            <code>{`/g/${encodeURIComponent(entry.id)}/r/${encodeURIComponent(revision)}`}</code>
          )}
          {report.checkedAt && (
            <span>
              {source === "Simulated" ? "Owner check" : "Author run"} ·{" "}
              {report.checkedAt}
            </span>
          )}
          {readings.map((r, i) => (
            <span key={i}>
              <strong>
                {r.label} {r.actual != null ? r.actual + " " + r.unit : r.value}
              </strong>
              {r.judgment && (
                <span>
                  Original Spec {r.expected} {r.unit} · {r.judgment}
                </span>
              )}
              {r.revised && (
                <span>
                  Revised limit {r.revised.expected} {r.unit} ·{" "}
                  {r.revised.judgment} (no rerun)
                </span>
              )}
              {r.method && <code>{r.method}</code>}
            </span>
          ))}
          {url ? (
            <a href={url}>Open this test</a>
          ) : folderId ? (
            "Exact test unavailable"
          ) : null}
        </span>
      )}
    </span>
  );
}
