import {
  galleryCardReading,
  galleryCardReadingValue,
} from "../gallery-card-reading";
import type { GalleryFeedEntry } from "../gallery-client";

const sourceLabels = {
  target: "Design target",
  measured: "Simulated",
  author: "From description",
} as const;

/** What a circuit's card says of it: its readings, their source and conditions. */
export function GalleryCardFacts({
  card,
  readings,
}: {
  card: NonNullable<GalleryFeedEntry["card"]>;
  readings: GalleryFeedEntry["cardReadings"];
}) {
  return (
    <span className="gallery-tile-facts">
      {card.metrics.length > 0 && (
        <span className="gallery-tile-metrics">
          {card.metrics.map((metric, index) => {
            const reading = readings?.[index];
            const shown = reading && galleryCardReading(reading);
            return (
              <span
                key={index}
                className="gallery-tile-metric"
                title={[metric, ...(reading?.conditions ?? [])].join(" · ")}
              >
                <span className="gallery-tile-metric-label">
                  {shown?.label ?? metric}
                </span>
                {shown && (
                  <>
                    {" "}
                    <span className="gallery-tile-metric-value">
                      {/* A design target reads as its author set it. */}
                      {card.source === "measured"
                        ? galleryCardReadingValue(shown.value)
                        : shown.value}
                    </span>
                  </>
                )}
              </span>
            );
          })}
          <small className="gallery-tile-source">
            {sourceLabels[card.source]}
          </small>
        </span>
      )}
      {card.conditions.length > 0 && (card.source === "author" || readings) && (
        <span>{card.conditions.join(" · ")}</span>
      )}
      {readings?.map((reading, index) =>
        reading.conditions?.length ? (
          <span key={index}>
            {galleryCardReading(reading).label} (
            {reading.conditions.join(" · ")})
          </span>
        ) : null,
      )}
      {card.feature && <span>{card.feature}</span>}
    </span>
  );
}
