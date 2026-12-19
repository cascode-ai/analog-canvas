import { useEffect, useState } from "react";
import { opensExplanation } from "./gallery-credit";

type Insights = {
  start: string;
  end: string;
  daily: { day: string; opens: number }[];
  opens: number | null;
  entries: {
    id: string;
    name: string;
    opens: number | null;
    likes: number;
    reuses: number;
  }[];
  more: boolean;
};
const periods = [7, 30, 90];

function Trend({ data, days }: { data: Insights; days: number }) {
  const [selected, select] = useState(days - 1);
  const counts = new Map(data.daily.map((row) => [row.day, row.opens]));
  const max = Math.max(1, ...counts.values());
  const dates = Array.from({ length: days }, (_, i) =>
    new Date(Date.parse(data.start) + i * 86400000).toISOString().slice(0, 10),
  );
  const day = dates[selected] ?? data.end;
  const reading =
    day + " · " + (counts.get(day)?.toLocaleString() ?? "No record");
  return (
    <>
      <div className="insights-readout">
        <strong>{data.opens?.toLocaleString() ?? "—"}</strong> recorded opens
        {data.daily.length > 0 && <output>{reading}</output>}
      </div>
      {data.daily.length === 0 ? (
        <p>No opens recorded for this period.</p>
      ) : (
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
            aria-label="Daily Project opens"
            aria-valuetext={reading}
            onChange={(event) => select(event.currentTarget.valueAsNumber)}
          />
        </div>
      )}
      <div className="insights-bounds">
        <span>{data.start}</span>
        <span>{data.end} UTC</span>
      </div>
    </>
  );
}

export function PortfolioInsights({ username }: { username: string }) {
  const [days, choose] = useState(30);
  const [offset, go] = useState(0);
  const [data, set] = useState<Insights | null>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    set(undefined);
    void fetch(
      "/api/gallery/portfolio/" +
        username +
        "?insights=" +
        days +
        "&offset=" +
        offset,
      { signal, cache: "no-store" },
    )
      .then(async (response) => {
        if (!response.ok) throw Error();
        const value = (await response.json()) as Insights;
        if (!signal.aborted) set(value);
      })
      .catch(() => {
        if (!signal.aborted) set(null);
      });
    return () => controller.abort();
  }, [username, days, offset]);
  return (
    <section className="portfolio-insights" aria-label="Project opens">
      <header>
        <h2>Project opens</h2>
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
          {data === null ? "Insights unavailable." : "Loading Insights…"}
        </p>
      ) : (
        <>
          <Trend data={data} days={days} />
          <p>{opensExplanation} Gaps and dashes mean no recorded data.</p>
          {data.entries.length ? (
            <table>
              <caption>
                Opens cover the selected period. Likes and public reuses are
                cumulative.
              </caption>
              <thead>
                <tr>
                  <th scope="col">Circuit</th>
                  <th scope="col">Opens</th>
                  <th scope="col">Likes</th>
                  <th scope="col">Reuses</th>
                </tr>
              </thead>
              <tbody>
                {data.entries.map((row) => (
                  <tr key={row.id}>
                    <th scope="row">
                      <a href={"/g/" + row.id}>{row.name}</a>
                    </th>
                    <td>{row.opens?.toLocaleString() ?? "—"}</td>
                    <td>{row.likes.toLocaleString()}</td>
                    <td>{row.reuses.toLocaleString()}</td>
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
