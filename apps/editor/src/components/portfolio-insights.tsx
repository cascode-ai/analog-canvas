import { useEffect, useState } from "react";

import { viewsExplanation } from "../gallery-views";
import { readCredit } from "./portfolio-visibility";

type Insights = {
  /** The first day views were counted. */
  since: string;
  start: string;
  end: string;
  daily: { day: string; views: number }[];
  views: number;
  entries: {
    id: string;
    name: string;
    views: number;
    likes: number;
    reuses: number;
  }[];
  more: boolean;
  /** Whether any of the author's circuits, on any page, was reused. */
  reused: boolean;
};
const periods = [7, 30, 90];
const DAY = 86400000;
// A UTC day as the site writes dates, the same day in every time zone.
function dayLabel(day: string) {
  const date = new Date(day);
  return date.toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    ...(date.getUTCFullYear() === new Date().getUTCFullYear()
      ? {}
      : { year: "numeric" }),
  });
}

function Trend({ data }: { data: Insights }) {
  const counts = new Map(data.daily.map((row) => [row.day, row.views]));
  const days =
    Math.round((Date.parse(data.end) - Date.parse(data.start)) / DAY) + 1;
  const dates = Array.from({ length: days }, (_, i) =>
    new Date(Date.parse(data.start) + i * DAY).toISOString().slice(0, 10),
  );
  const latest = dates.findLastIndex((date) => counts.has(date));
  const [chosen, select] = useState<number>();
  const selected = chosen ?? Math.max(0, latest);
  const max = Math.max(1, ...counts.values());
  const day = dates[selected] ?? data.end;
  const reading =
    dayLabel(day) + " · " + (counts.get(day) ?? 0).toLocaleString();
  return (
    <>
      <div className="insights-readout">
        <strong>{data.views.toLocaleString()}</strong>{" "}
        {data.views === 1 ? "view" : "views"}
        {data.daily.length > 0 && <output>{reading}</output>}
      </div>
      {data.daily.length > 0 && (
        <div className="insights-trend">
          {dates.map((date, index) => {
            const value = counts.get(date);
            return (
              <span
                key={date}
                aria-hidden="true"
                className={index === selected ? "selected" : ""}
              >
                {value !== undefined && (
                  <i style={{ height: (value / max) * 100 + "%" }} />
                )}
              </span>
            );
          })}
          <input
            type="range"
            min={0}
            max={days - 1}
            value={selected}
            aria-label="Daily views"
            aria-valuetext={reading}
            onChange={(event) => select(event.currentTarget.valueAsNumber)}
          />
        </div>
      )}
      <div className="insights-bounds">
        <span>{dayLabel(data.start)}</span>
        <span>{dayLabel(data.end)} UTC</span>
      </div>
    </>
  );
}

export function PortfolioInsights({ username }: { username: string }) {
  const [days, choose] = useState(30);
  const [offset, go] = useState(0);
  const [attempt, retry] = useState(0);
  const query =
    "portfolio/" + username + "?insights=" + days + "&offset=" + offset;
  const [answer, set] = useState<{
    query: string;
    attempt: number;
    data: Insights | null;
  }>();
  const data =
    answer?.query === query && answer.attempt === attempt
      ? answer.data
      : undefined;
  useEffect(
    () =>
      readCredit<Insights>(query, (value) =>
        set({ query, attempt, data: value }),
      ),
    [query, attempt],
  );
  const counting = data && data.start <= data.end;
  const reused = data?.reused;
  return (
    <section className="portfolio-insights" aria-label="Views">
      <header>
        <h2>Views</h2>
        <select
          aria-label="Time period"
          value={days}
          onChange={(e) => {
            choose(Number(e.currentTarget.value));
            go(0);
          }}
        >
          {periods.map((n) => (
            <option key={n} value={n}>
              Last {n} days
            </option>
          ))}
        </select>
      </header>
      {!data ? (
        <p role="status">
          {data === null ? (
            <>
              Insights unavailable.{" "}
              <button type="button" onClick={() => retry((n) => n + 1)}>
                Retry
              </button>
            </>
          ) : (
            "Loading Insights…"
          )}
        </p>
      ) : (
        <>
          {counting ? (
            <Trend key={data.start + days} data={data} />
          ) : (
            <p>Views are counted from {dayLabel(data.since)}.</p>
          )}
          <p>
            {viewsExplanation}
            {counting && " Counted from " + dayLabel(data.since) + "."}
          </p>
          {data.entries.length ? (
            <table>
              <caption>
                Views cover the selected period. Likes
                {reused ? " and public reuses are" : " are"} totals.
              </caption>
              <thead>
                <tr>
                  <th scope="col">Circuit</th>
                  <th scope="col">Views</th>
                  <th scope="col">Likes</th>
                  {reused && <th scope="col">Reuses</th>}
                </tr>
              </thead>
              <tbody>
                {data.entries.map((row) => (
                  <tr key={row.id}>
                    <th scope="row">
                      <a href={"/g/" + row.id}>{row.name}</a>
                    </th>
                    <td>{row.views.toLocaleString()}</td>
                    <td>{row.likes.toLocaleString()}</td>
                    {reused && <td>{row.reuses.toLocaleString()}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p>No public circuits.</p>
          )}
          <div className="portfolio-pages">
            {offset > 0 && (
              <button type="button" onClick={() => go(offset - 30)}>
                Previous
              </button>
            )}
            {data.more && (
              <button type="button" onClick={() => go(offset + 30)}>
                Next
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
