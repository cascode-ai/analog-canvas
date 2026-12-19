import "../styles/gallery-entry.css";
import "../styles/privacy.css";
import "./whats-new.css";

import { useLayoutEffect } from "react";

import { usePageTitle } from "../app/use-page-title";
import { CHANGE_LOG, type ChangeLogDay } from "./change-log";
import { GalleryChrome } from "./gallery-chrome";
import { SITE_REPOSITORY_URL } from "./site-resource-links";
import { discordInviteUrl, DiscordMark } from "./product-navigation";
import { markWhatsNewRead } from "./whats-new";

const MONTH = new Intl.DateTimeFormat("en-US", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const DAY = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
const at = (date: string) => new Date(`${date}T00:00:00.000Z`);

/** The change log's days by month, newest first, as the page lists them. */
export function changeLogMonths(
  days: readonly ChangeLogDay[] = CHANGE_LOG,
): { month: string; days: ChangeLogDay[] }[] {
  const months: { month: string; days: ChangeLogDay[] }[] = [];
  for (const day of days) {
    const month = MONTH.format(at(day.date));
    const last = months.at(-1);
    if (last?.month === month) last.days.push(day);
    else months.push({ month, days: [day] });
  }
  return months;
}

/**
 * What's new (`/changelog`): ways in for newcomers and questions, then what
 * changed each day, readable signed out; a day of several changes numbers
 * them.
 */
export function ChangeLogPage() {
  usePageTitle("What's new");
  // Before the first paint, so its header never shows the dot.
  useLayoutEffect(markWhatsNewRead, []);
  const discord = discordInviteUrl();
  return (
    <main className="review-shell" data-testid="change-log-page">
      <GalleryChrome subtitle="What's new" />
      <article className="page-body privacy-document change-log">
        <h1>What's new</h1>
        <section className="whats-new-start" aria-label="Start here">
          <a className="whats-new-card" href="/new">
            <strong>New to Analog Canvas?</strong>
            <span>
              Draw a 5T amplifier, let an Agent edit it and share it to the
              Gallery, in three short steps.
            </span>
            <span className="whats-new-go">Take the quick tour →</span>
          </a>
          {discord ? (
            <a
              className="whats-new-card"
              href={discord}
              target="_blank"
              rel="noreferrer"
            >
              <strong>
                <DiscordMark /> Questions about a circuit?
              </strong>
              <span>
                Bring a schematic to #circuits on Discord. Leave the answer in
                the circuit's Feedback, where the next reader finds it.
              </span>
              <span className="whats-new-go">Open Discord ↗</span>
            </a>
          ) : null}
        </section>
        <p className="privacy-updated">
          What changed in Analog Canvas, day by day. Every commit is on{" "}
          <a href={`${SITE_REPOSITORY_URL}/commits/main`}>GitHub</a>.
        </p>
        {changeLogMonths().map(({ month, days }) => (
          <section key={month} aria-label={month}>
            <h2>{month}</h2>
            <ol className="change-log-days">
              {days.map((day) => (
                <li key={day.date} data-testid="change-log-day">
                  <time dateTime={day.date}>{DAY.format(at(day.date))}</time>
                  {day.items.length === 1 ? (
                    <span>{day.items[0]}</span>
                  ) : (
                    <ol className="change-log-items">
                      {day.items.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ol>
                  )}
                </li>
              ))}
            </ol>
          </section>
        ))}
      </article>
    </main>
  );
}
