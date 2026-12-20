import { useEffect, useState } from "react";

import { VIEWS_SINCE, viewsExplanation } from "../gallery-views";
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
  /** Public circuits without views in the period. */
  quiet: number;
  /** Whether any of the author's circuits, on any page, was reused. */
  reused: boolean;
};
const periods = [7, 30, 90];
const DAY = 86400000;
const isoDay = (time: number) => new Date(time).toISOString().slice(0, 10);
// Periods that show different days: those already counted in full, and the
// shortest that covers every counted day. Until a week is counted only one.
function offeredPeriods() {
  const counted =
    Math.round(
      (Date.parse(isoDay(Date.now())) - Date.parse(VIEWS_SINCE)) / DAY,
    ) + 1;
  const covering = periods.find((n) => n >= counted) ?? 90;
  return periods.filter((n) => n < counted || n === covering);
}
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

function Trend({ data, days }: { data: Insights; days: number }) {
  const counts = new Map(data.daily.map((row) => [row.day, row.views]));
  // The whole period, with the days before counting began shown empty.
  const first = Date.parse(data.end) - (days - 1) * DAY;
  const dates = Array.from({ length: days }, (_, i) => isoDay(first + i * DAY));
  const latest = dates.findLastIndex((date) => counts.has(date));
  const [chosen, select] = useState<number>();
  const selected = chosen ?? (latest < 0 ? days - 1 : latest);
  const max = Math.max(1, ...counts.values());
  const day = dates[selected] ?? data.end;
  const reading =
    dayLabel(day) +
    " · " +
    (day < data.since
      ? "not counted yet"
      : (counts.get(day) ?? 0).toLocaleString());
  return (
    <>
      <div className="insights-readout">
        <strong>{data.views.toLocaleString()}</strong>{" "}
        {data.views === 1 ? "view" : "views"}
        <output>{reading}</output>
      </div>
      <div className="insights-trend">
        {dates.map((date, index) => {
          const value = counts.get(date);
          return (
            <span
              key={date}
              aria-hidden="true"
              className={
                (date < data.since ? "uncounted" : "") +
                (index === selected ? " selected" : "")
              }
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
      <div className="insights-bounds">
        <span>{dayLabel(isoDay(first))}</span>
        <span>{dayLabel(data.end)} UTC</span>
      </div>
    </>
  );
}

// Below the last page: how many circuits the period left out.
function quietLine({ entries, quiet }: Insights, offset: number) {
  const listed = entries.length + offset > 0;
  if (!quiet) return listed ? null : "No public circuits.";
  if (!listed) return "No circuit had views in this period.";
  return (
    quiet.toLocaleString() +
    (quiet === 1 ? " other circuit" : " other circuits") +
    " had no views in this period."
  );
}

export function PortfolioInsights({ username }: { username: string }) {
  const offered = offeredPeriods();
  const [days, choose] = useState(Math.min(30, ...offered.slice(-1)));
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
        {offered.length > 1 ? (
          <select
            aria-label="Time period"
            value={days}
            onChange={(e) => {
              choose(Number(e.currentTarget.value));
              go(0);
            }}
          >
            {offered.map((n) => (
              <option key={n} value={n}>
                Last {n} days
              </option>
            ))}
          </select>
        ) : (
          <span>Last {days} days</span>
        )}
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
            <Trend key={data.start + days} data={data} days={days} />
          ) : (
            <p>Views are counted from {dayLabel(data.since)}.</p>
          )}
          <p>
            {viewsExplanation}
            {counting &&
              Date.parse(data.end) - (days - 1) * DAY <
                Date.parse(data.since) &&
              " Counting began " + dayLabel(data.since) + "."}
            {data.entries.length > 0 &&
              " Likes" +
                (reused ? " and reuses are" : " are") +
                " all-time totals."}
          </p>
          {data.entries.length > 0 && (
            <table aria-label="Views by circuit">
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
          )}
          {!data.more && quietLine(data, offset) && (
            <p className="insights-quiet">{quietLine(data, offset)}</p>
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
