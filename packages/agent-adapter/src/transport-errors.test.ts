import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { AgentTransportErrorCodeSchema } from "./envelope.js";
import {
  AGENT_TRANSPORT_ERRORS,
  agentTransportErrorCategory,
  agentTransportErrorStatus,
} from "./transport-errors.js";

describe("agent transport error table", () => {
  it("describes every wire error code with a status, category and message", () => {
    const categories = new Set([
      "unrecoverable-credential",
      "editor-offline",
      "retryable",
      "request-rejected",
    ]);
    for (const code of AgentTransportErrorCodeSchema.options) {
      const descriptor = AGENT_TRANSPORT_ERRORS[code];
      expect(Number.isInteger(descriptor.status), code).toBe(true);
      expect(descriptor.status, code).toBeGreaterThanOrEqual(400);
      expect(categories.has(descriptor.category), code).toBe(true);
      expect(descriptor.message.length, code).toBeGreaterThan(0);
    }
  });

  it("keeps status and category orthogonal per code", () => {
    // Both are 409 responses, but only the expired session invalidates the
    // stored credential; the client must not discard a reusable pairing.
    expect(agentTransportErrorStatus("SESSION_EXPIRED")).toBe(409);
    expect(agentTransportErrorCategory("SESSION_EXPIRED")).toBe(
      "unrecoverable-credential",
    );
    expect(agentTransportErrorCategory("SESSION_PAUSED")).toBe(
      "request-rejected",
    );
  });

  it("preserves the wire projections the worker and client relied on", () => {
    expect(agentTransportErrorStatus("TOKEN_INVALID")).toBe(401);
    expect(agentTransportErrorCategory("TOKEN_INVALID")).toBe(
      "unrecoverable-credential",
    );
    expect(agentTransportErrorStatus("SESSION_NOT_FOUND")).toBe(404);
    expect(agentTransportErrorStatus("FILE_TOO_LARGE")).toBe(413);
    expect(agentTransportErrorStatus("RATE_LIMITED")).toBe(429);
    expect(agentTransportErrorCategory("RATE_LIMITED")).toBe("retryable");
    expect(agentTransportErrorStatus("EDITOR_OFFLINE")).toBe(503);
    expect(agentTransportErrorCategory("EDITOR_OFFLINE")).toBe(
      "editor-offline",
    );
    expect(agentTransportErrorStatus("REQUEST_TIMEOUT")).toBe(504);
    expect(agentTransportErrorCategory("REQUEST_TIMEOUT")).toBe("retryable");
  });

  it("keeps a credential valid at its own site, and ends a taken-over or reused pairing", () => {
    expect(agentTransportErrorStatus("CLAIM_WRONG_SITE")).toBe(421);
    expect(agentTransportErrorCategory("CLAIM_WRONG_SITE")).toBe(
      "request-rejected",
    );
    for (const code of [
      "SESSION_TAKEN_OVER",
      "CLAIM_ALREADY_REDEEMED",
    ] as const) {
      expect(agentTransportErrorStatus(code)).toBe(409);
      expect(agentTransportErrorCategory(code)).toBe(
        "unrecoverable-credential",
      );
    }
  });

  // An adapter released before a code existed reads it this way: it reports
  // the relay's message and keeps running.
  it("treats codes outside the enum as rejected requests", () => {
    expect(agentTransportErrorCategory("SOMETHING_NEW")).toBe(
      "request-rejected",
    );
  });

  // HTTP clients get no category on the wire, so the served recovery
  // reference lists each code under one; this table decides which.
  it("lists each code under its own category in the served recovery reference", () => {
    const text = readFileSync(
      new URL("../../../docs/agent/response-semantics.md", import.meta.url),
      "utf8",
    );
    const listed = new Map<string, string>();
    let rest: string | undefined;
    for (const row of text.matchAll(/^\| `([a-z-]+)` +\| (.+?) +\|/gmu)) {
      const [, category, codes] = row;
      if (codes === "the rest") rest = category;
      for (const [, code] of codes!.matchAll(/`([A-Z_]+)`/gu))
        listed.set(code!, category!);
    }
    expect(rest).toBe("request-rejected");
    for (const code of AgentTransportErrorCodeSchema.options)
      expect(listed.get(code) ?? rest, code).toBe(
        agentTransportErrorCategory(code),
      );
  });
});
