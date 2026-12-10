import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  AUTH_HANDOFF_COOKIE,
  AUTH_HANDOFF_TTL_MS,
  AUTH_SESSION_COOKIE,
  AUTH_SESSION_TTL_SECONDS,
  AUTH_STATE_COOKIE,
} from "../../../../worker/auth-do";
import {
  AGENT_HASH_RETENTION_DAYS,
  ANALYTICS_OPT_OUT_COOKIE,
  ANALYTICS_PERSISTENCE_IDENTITY,
  OPT_OUT_COOKIE_MAX_AGE,
  RETIRED_ANALYTICS_COOKIES,
  VISITOR_COOKIE_MAX_AGE,
} from "../../analytics/worker";
import { PrivacyPage, SITE_COOKIES } from "./privacy-page";

const lifetime = (name: string) =>
  SITE_COOKIES.find((cookie) => cookie.name === name)?.lifetime;

describe("privacy notice", () => {
  it("lists every cookie the site sets, with the lifetimes the code uses", () => {
    // A new cookie in the Worker without a row here fails this test.
    expect(SITE_COOKIES.map((cookie) => cookie.name).sort()).toEqual(
      [
        AUTH_SESSION_COOKIE,
        AUTH_STATE_COOKIE,
        AUTH_HANDOFF_COOKIE,
        ANALYTICS_PERSISTENCE_IDENTITY.visitorCookie,
        ANALYTICS_OPT_OUT_COOKIE,
      ].sort(),
    );
    expect(lifetime(AUTH_SESSION_COOKIE)).toBe(
      `${AUTH_SESSION_TTL_SECONDS / 86_400} days`,
    );
    expect(lifetime(AUTH_HANDOFF_COOKIE)).toBe(
      `${AUTH_HANDOFF_TTL_MS / 60_000} minute`,
    );
    expect(VISITOR_COOKIE_MAX_AGE).toBe(365 * 86_400);
    expect(lifetime(ANALYTICS_PERSISTENCE_IDENTITY.visitorCookie)).toMatch(
      /^1 year .*never renewed$/u,
    );
    // Thirteen months, the most audience-measurement rules allow.
    expect(OPT_OUT_COOKIE_MAX_AGE).toBeLessThanOrEqual(396 * 86_400);
    expect(lifetime(ANALYTICS_OPT_OUT_COOKIE)).toBe("13 months");
    const markup = renderToStaticMarkup(<PrivacyPage />);
    for (const cookie of SITE_COOKIES)
      expect(markup).toContain(`<code>${cookie.name}</code>`);
    for (const retired of RETIRED_ANALYTICS_COOKIES)
      expect(markup).not.toContain(retired);
  });

  it("says what an Agent's edits leave, kept as long as the code keeps them (#2793)", () => {
    const markup = renderToStaticMarkup(<PrivacyPage />);
    expect(markup).toContain(
      "When an agent you connect changes a drawing through the site, the site counts the change.",
    );
    expect(markup).toContain(
      "or with the agent session when neither is there, so a Project edited many times counts once. Agents run by scripts or without a browser are counted too.",
    );
    expect(markup).toContain(
      `The hashes are kept for ${AGENT_HASH_RETENTION_DAYS} days; after that only daily counts remain.`,
    );
    expect(markup).toContain(
      "its data is deleted when it ends, apart from the edit and request counts described under Visit statistics.",
    );
  });

  it("says the site counts an Agent's requests and their size, never their content (#2794)", () => {
    expect(renderToStaticMarkup(<PrivacyPage />)).toContain(
      "For each agent session and day it also counts the agent’s requests and their size in bytes, never their content.",
    );
  });

  it("says the site counts MCP tool calls and estimates their tokens, never the text (#2795)", () => {
    expect(renderToStaticMarkup(<PrivacyPage />)).toContain(
      "When the agent works through the site’s MCP adapter, it also counts the adapter’s tool calls and the adapter’s estimate of how many tokens their text came to, never the text itself, and which requests came through an older adapter release.",
    );
  });
});
