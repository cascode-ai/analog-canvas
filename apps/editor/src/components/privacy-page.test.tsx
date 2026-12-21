import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  AUTH_HANDOFF_COOKIE,
  AUTH_HANDOFF_TTL_MS,
  AUTH_OWNER_COOKIE,
  AUTH_SESSION_COOKIE,
  AUTH_SESSION_TTL_SECONDS,
} from "../../../../worker/auth-do";
import { REGIONAL_SESSION_COOKIE } from "../../../../worker/regional-auth-contract";
import {
  REGIONAL_LOGIN_SECONDS,
  REGIONAL_SESSION_SECONDS,
} from "../../../../worker/regional-session";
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

/**
 * The name of every cookie the Worker and its analytics write, read from
 * where each one is written: `cookie(NAME, …)`, `setCookie(NAME, …)` or a
 * `${NAME}=…; Path=` template. A name that cannot be read fails the test.
 */
function cookiesTheCodeSets(): string[] {
  const root = join(import.meta.dirname, "../../../..");
  const source = ["worker", "apps/editor/analytics"]
    .flatMap((directory) =>
      readdirSync(join(root, directory))
        .filter((name) => /(?<!\.test|test-support)\.ts$/u.test(name))
        .map((name) => readFileSync(join(root, directory, name), "utf8")),
    )
    .join("\n");
  const text = (expression: string): string => {
    const literal = /^"([^"]+)"$/u.exec(expression)?.[1];
    if (literal) return literal;
    const name = expression.split(".").at(-1)!;
    const value = new RegExp(
      `\\b${name}(?:: string)?(?: =|:)\\s*("[^"]+"|[A-Z][\\w.]+)`,
      "u",
    ).exec(source)?.[1];
    if (!value) throw new Error(`Unreadable cookie name ${expression}`);
    return text(value);
  };
  const written = [
    ...source.matchAll(/\b(?:setCookie|cookie)\(\s*("[^"]+"|[A-Z][A-Z_]+)/gu),
    ...source.matchAll(/`\$\{([A-Z][A-Z_]+)\}=[^`]*; Path=/gu),
  ];
  return [...new Set(written.map((match) => text(match[1]!)))].sort();
}

describe("privacy notice", () => {
  it("lists every cookie the site sets, with the lifetimes the code uses", () => {
    expect(SITE_COOKIES.map((cookie) => cookie.name).sort()).toEqual(
      cookiesTheCodeSets(),
    );
    expect(lifetime(AUTH_OWNER_COOKIE)).toBe(lifetime(AUTH_SESSION_COOKIE));
    expect(lifetime(REGIONAL_SESSION_COOKIE)).toBe(
      `${REGIONAL_SESSION_SECONDS / 86_400} days`,
    );
    expect(lifetime("icm_regional_login")).toBe(
      `${REGIONAL_LOGIN_SECONDS / 60} minutes`,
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

  it("names the Hangzhou server and where simulations run", () => {
    const markup = renderToStaticMarkup(<PrivacyPage />);
    expect(markup).toContain(
      "<strong>A server in Hangzhou, China</strong>, runs the same site",
    );
    expect(markup).toContain(
      "<strong>Simulations</strong> run in your own browser",
    );
    expect(markup).not.toContain("run on the site’s servers");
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
