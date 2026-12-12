import type { ReactNode } from "react";

/** A section's heading over its 2px rule, with its meta at the right. */
export function SectionHead({
  title,
  id,
  aside,
  meta,
}: {
  title: string;
  id: string;
  aside?: string;
  meta?: ReactNode;
}) {
  return (
    <div className="analytics-section-head">
      <h2 id={id}>{title}</h2>
      <div className="analytics-section-head-meta">
        {meta}
        {aside && (
          <span className="analytics-aside" aria-hidden="true">
            {aside}
          </span>
        )}
      </div>
    </div>
  );
}
