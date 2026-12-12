import { describe, expect, it } from "vitest";
import {
  AgentRedemptionKeySchema,
  agentSiteSessionId,
} from "@icm/agent-adapter";
import { AgentHttpClient } from "./http-client.js";

const BASE = "https://relay.test";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Bodies an editor answers with are tested against the real editor, in
// apps/editor/src/agent/agent-http-client-live.test.ts. These are the relay
// and network side.
describe("agent http client", () => {
  it.each(["TimeoutError", "TypeError"])(
    "records %s failures without credentials or request body",
    async (name) => {
      const http = new AgentHttpClient({
        baseUrl: BASE,
        fetch: async () => {
          throw new DOMException("network-fault", name);
        },
      });
      await expect(
        http.circuit("s", "private-token", {
          apiVersion: "3.0",
          requestId: "uncertain-id",
          operation: "snapshot",
          documentId: "main",
        }),
      ).rejects.toThrow();
      expect(http.requestTimings[0]).toMatchObject({
        requestId: "uncertain-id",
        operation: "snapshot",
        attempt: 1,
        outcome: name === "TimeoutError" ? "timeout" : "network-error",
      });
      expect(JSON.stringify(http.requestTimings)).not.toMatch(
        /private-token|documentId|network-fault/,
      );
    },
  );
  it("keeps streamed artifact authorization on this session and refuses redirects", async () => {
    let calls = 0;
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async (url, init) => {
        calls++;
        expect(String(url)).toBe(
          `${BASE}/api/agent/sessions/session/artifacts/file`,
        );
        expect(init?.redirect).toBe("error");
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer private-token",
        );
        expect(new Headers(init?.headers).get("range")).toBe("bytes=5-");
        return new Response("bytes");
      },
    });
    const response = await http.downloadArtifact(
      "session",
      "private-token",
      "/api/agent/sessions/session/artifacts/file",
      5,
    );
    expect(await response.text()).toBe("bytes");
    for (const path of [
      "https://elsewhere.test/file",
      "/api/agent/sessions/other/artifacts/file",
      "/api/agent/sessions/session/artifacts/../status",
    ]) {
      await expect(
        http.downloadArtifact("session", "private-token", path),
      ).rejects.toThrow();
    }
    expect(calls).toBe(1);
  });
  it("reads the canonical Session status using bearer authentication and a short deadline", async () => {
    const observation = {
      ok: true,
      sessionId: "s",
      projectId: "p",
      documentIds: ["d"],
      authorization: "paused",
      editor: "detached",
      observedAt: 100,
      expiresAt: 200,
    };
    let invalid = false;
    const client = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async (url, init) => {
        expect(String(url)).toBe(`${BASE}/api/agent/sessions/s/status`);
        expect(init?.method).toBe("GET");
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer private",
        );
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return jsonResponse(
          200,
          invalid ? { ...observation, agentToken: "leak" } : observation,
        );
      },
    });
    expect(await client.status("s", "private")).toEqual(observation);
    invalid = true;
    await expect(client.status("s", "private")).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
    });
  });
  it("reads captured Specs without legacy waveform projections and still rejects unknown fields", async () => {
    const outputData = {
      schemaVersion: 1,
      analyses: [],
      diagnostics: [],
      specs: {
        schemaVersion: 1,
        runId: "run",
        preparedId: "prepared",
        inputDigest: "a".repeat(64),
        results: [],
      },
    };
    const body = {
      apiVersion: "3.0",
      requestId: "spec-read",
      operation: "read",
      ok: true,
      run: {
        id: "run",
        preparedId: "prepared",
        inputRevision: "input",
        state: "finished",
        artifacts: [],
        outputData,
      },
    };
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () => jsonResponse(200, body),
    });
    const request = {
      apiVersion: "3.0" as const,
      requestId: "spec-read",
      operation: "read" as const,
      runId: "run",
    };
    expect(await http.simulation("session", "token", request)).toEqual(body);
    Object.assign(outputData.specs, { unknown: true });
    const rejected = await http
      .simulation("session", "token", request)
      .catch((error: unknown) => error);
    expect(rejected).toMatchObject({
      code: "INVALID_RESPONSE",
      category: "request-rejected",
    });
    expect(String(rejected)).toContain(
      "run.outputData.specs (unrecognized_keys)",
    );
    expect(String(rejected)).not.toContain("unknown");
    delete (outputData.specs as Record<string, unknown>).unknown;
    expect(await http.simulation("session", "token", request)).toEqual(body);
  });
  it("backs off on 429 with byte-identical mutation retries and a finite budget", async () => {
    const bodies: string[] = [];
    const waits: number[] = [];
    const http = new AgentHttpClient({
      baseUrl: BASE,
      sleep: async (ms) => {
        waits.push(ms);
      },
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return new Response(
          JSON.stringify({
            error: { code: "RATE_LIMITED", message: "slow down" },
          }),
          { status: 429, headers: { "retry-after": "2" } },
        );
      },
    });
    await expect(
      http.circuit("s", "t", {
        apiVersion: "3.0",
        requestId: "same-id",
        transactionId: "same-tx",
        operation: "transact",
        documentId: "main",
        expectedRevision: 0,
        edits: [{ kind: "remove_instance", instanceId: "M1" }],
      }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(waits).toEqual([2000, 2000]);
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies).size).toBe(1);
    expect(
      http.requestTimings.map(
        ({ requestId, operation, attempt, status, outcome }) => ({
          requestId,
          operation,
          attempt,
          status,
          outcome,
        }),
      ),
    ).toEqual(
      [1, 2, 3].map((attempt) => ({
        requestId: "same-id",
        operation: "transact",
        attempt,
        status: 429,
        outcome: attempt < 3 ? "retry" : "http-error",
      })),
    );
  });
  it("honors Retry-After beyond the local wait budget without retrying early", async () => {
    const http = new AgentHttpClient({
      baseUrl: BASE,
      sleep: async () => {
        throw new Error("must not wait");
      },
      fetch: async () =>
        new Response("{}", { status: 429, headers: { "retry-after": "120" } }),
    });
    await expect(http.claim("s.c")).rejects.toMatchObject({ httpStatus: 429 });
  });
  it("redeems a claim code and derives the session id from its prefix", async () => {
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async (input, init) => {
        expect(String(input)).toBe(`${BASE}/api/agent/claims`);
        const body = JSON.parse(String(init?.body)) as { claimCode: string };
        expect(body.claimCode).toBe("session-9.code-123");
        return jsonResponse(200, {
          ok: true,
          sessionId: "session-9",
          agentToken: "tok",
          tokenExpiresAt: 456,
          connectorToken: "connector",
          connectorExpiresAt: 789,
          scopes: ["circuit.snapshot"],
          projectId: "project-1",
          documentIds: ["main"],
        });
      },
    });
    const claim = await http.claim("session-9.code-123");
    expect(claim.sessionId).toBe("session-9");
    expect(claim.projectId).toBe("project-1");
  });
  it("names its adapter release on claim and resume, and reads the origin's MCP manifest (#1844)", async () => {
    const seen: Array<[string, string | null]> = [];
    const credential = {
      ok: true,
      sessionId: "s",
      agentToken: "tok",
      tokenExpiresAt: 456,
      connectorToken: "connector",
      connectorExpiresAt: 789,
      scopes: ["circuit.snapshot"],
      projectId: "project-1",
      documentIds: ["main"],
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = String(input).slice(BASE.length);
      seen.push([
        path,
        new Headers(init?.headers).get("x-agent-adapter-version"),
      ]);
      return path === "/api/agent/mcp-manifest.json"
        ? jsonResponse(200, { version: "9.9.9" })
        : jsonResponse(200, credential);
    };
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: fetchImpl,
      adapterVersion: "1.2.3",
    });
    await http.claim("s.c");
    await http.resumeConnector("s", "connector");
    expect(await http.mcpManifest()).toEqual({ version: "9.9.9" });
    expect(seen).toEqual([
      ["/api/agent/claims", "1.2.3"],
      ["/api/agent/connectors/resume", "1.2.3"],
      ["/api/agent/mcp-manifest.json", null],
    ]);
    // A client that names no release sends no header.
    seen.length = 0;
    await new AgentHttpClient({ baseUrl: BASE, fetch: fetchImpl }).claim("s.c");
    expect(seen).toEqual([["/api/agent/claims", null]]);
    // A missing manifest is one failed read, outside the relay timings.
    const missing = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () => jsonResponse(404, { error: "Not found" }),
    });
    await expect(missing.mcpManifest()).rejects.toThrow("HTTP 404");
    expect(missing.requestTimings).toEqual([]);
  });
  it("names the release it downloaded for its next launch, read at each claim and resume (#2814)", async () => {
    const staged: Array<string | null> = [];
    const http = new AgentHttpClient({
      baseUrl: BASE,
      adapterVersion: "1.2.3",
      adapterStaged: () => next,
      fetch: async (_input, init) => {
        staged.push(new Headers(init?.headers).get("x-agent-adapter-staged"));
        return jsonResponse(200, {
          ok: true,
          sessionId: "s",
          agentToken: "tok",
          tokenExpiresAt: 456,
          connectorToken: "connector",
          connectorExpiresAt: 789,
          scopes: ["circuit.snapshot"],
          projectId: "project-1",
          documentIds: ["main"],
        });
      },
    });
    let next: string | undefined;
    await http.claim("s.c");
    next = "1.2.4";
    await http.resumeConnector("s", "connector");
    expect(staged).toEqual([null, "1.2.4"]);
  });
  it("refuses another site's Claim or connector before sending, naming its bound origin", async () => {
    let sent = 0;
    const http = new AgentHttpClient({
      baseUrl: `${BASE}/`,
      fetch: async () => {
        sent += 1;
        return jsonResponse(500, {});
      },
    });
    const foreign = agentSiteSessionId("http://localhost:18082", "id");
    for (const attempt of [
      () => http.claim(`${foreign}.code`),
      () => http.resumeConnector(foreign, "connector"),
    ])
      await expect(attempt()).rejects.toMatchObject({
        code: "CLAIM_WRONG_SITE",
        category: "request-rejected",
        message: expect.stringContaining(`bound to ${BASE}.`),
      });
    expect(sent).toBe(0);
  });

  it("sends its own site's and legacy untagged Claims, loopback names alike", async () => {
    const sent: string[] = [];
    const http = new AgentHttpClient({
      baseUrl: "http://localhost:5173",
      fetch: async (_input, init) => {
        sent.push(
          (JSON.parse(String(init?.body)) as { claimCode: string }).claimCode,
        );
        return jsonResponse(401, {
          ok: false,
          error: { code: "CLAIM_INVALID", message: "unknown" },
        });
      },
    });
    const own = `${agentSiteSessionId("http://127.0.0.1:5173", "id")}.code`;
    for (const claimCode of [own, "0b6c1f0e-2d6a-4a8e-9a43-3b1b5d1f7a10.code"])
      await expect(http.claim(claimCode)).rejects.toMatchObject({
        code: "CLAIM_INVALID",
      });
    expect(sent).toEqual([own, "0b6c1f0e-2d6a-4a8e-9a43-3b1b5d1f7a10.code"]);
  });

  it.each(["headers", "body"])(
    "recovers dropped Claim %s once at the original origin with the same private key",
    async (stage) => {
      const keys = new Set<string | null>();
      const redirects: (RequestRedirect | undefined)[] = [];
      const http = new AgentHttpClient({
        baseUrl: BASE,
        fetch: async (url, init) => {
          expect(String(url)).toBe(BASE + "/api/agent/claims");
          keys.add(new Headers(init?.headers).get("x-agent-redemption"));
          redirects.push(init?.redirect);
          if (redirects.length === 1) {
            if (stage === "headers") throw new TypeError("lost reply");
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new TypeError("lost body"));
                },
              }),
            );
          }
          return jsonResponse(200, {
            ok: true,
            sessionId: "s",
            agentToken: "secret",
            tokenExpiresAt: 456,
            connectorToken: "connector",
            connectorExpiresAt: 789,
            scopes: ["circuit.snapshot"],
            projectId: "p",
            documentIds: ["main"],
          });
        },
      });
      expect((await http.claim("s.code")).sessionId).toBe("s");
      expect(redirects).toEqual(["error", "error"]);
      expect(keys.size).toBe(1);
      expect(keys.has(null)).toBe(false);
    },
  );
  it("stops before using credentials returned for another session", async () => {
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () =>
        jsonResponse(200, {
          ok: true,
          sessionId: "other",
          agentToken: "secret",
          tokenExpiresAt: 456,
          connectorToken: "connector",
          connectorExpiresAt: 789,
          scopes: ["circuit.snapshot"],
          projectId: "p",
          documentIds: ["main"],
        }),
    });
    for (const call of [
      () => http.claim("s.code"),
      () => http.resumeConnector("s", "connector"),
    ])
      await expect(call()).rejects.toMatchObject({ code: "SESSION_MISMATCH" });
  });
  it("names one redemption key per adapter on claims only, so the relay can answer its retry", async () => {
    const keys: Array<[string, string | null]> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      keys.push([
        String(input).slice(BASE.length),
        new Headers(init?.headers).get("x-agent-redemption"),
      ]);
      return jsonResponse(409, {
        ok: false,
        error: { code: "CLAIM_ALREADY_REDEEMED", message: "redeemed" },
      });
    };
    const http = new AgentHttpClient({ baseUrl: BASE, fetch: fetchImpl });
    for (const attempt of [
      () => http.claim("s.c"),
      () => http.claim("s.c"),
      () => http.resumeConnector("s", "connector"),
      () =>
        new AgentHttpClient({ baseUrl: BASE, fetch: fetchImpl }).claim("s.c"),
    ])
      await expect(attempt()).rejects.toMatchObject({
        code: "CLAIM_ALREADY_REDEEMED",
        category: "unrecoverable-credential",
        httpStatus: 409,
      });
    const [first, retry, resume, other] = keys;
    expect(AgentRedemptionKeySchema.safeParse(first![1]).success).toBe(true);
    expect(retry).toEqual(first);
    expect(resume).toEqual(["/api/agent/connectors/resume", null]);
    expect(other![1]).not.toBe(first![1]);
  });

  it("normalizes a rejected claim into an unrecoverable credential error", async () => {
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () =>
        jsonResponse(401, {
          ok: false,
          error: { code: "CLAIM_INVALID", message: "bad code" },
        }),
    });
    await expect(http.claim("x.y")).rejects.toMatchObject({
      code: "CLAIM_INVALID",
      category: "unrecoverable-credential",
      httpStatus: 401,
    });
  });
  it("exchanges a persistent connector for a fresh bearer", async () => {
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async (input, init) => {
        expect(String(input)).toBe(`${BASE}/api/agent/connectors/resume`);
        expect(JSON.parse(String(init?.body))).toEqual({
          sessionId: "session-9",
          connectorToken: "connector-old",
        });
        return jsonResponse(200, {
          ok: true,
          sessionId: "session-9",
          agentToken: "fresh-bearer",
          tokenExpiresAt: 900,
          connectorToken: "connector-old",
          connectorExpiresAt: 9_000,
          scopes: ["circuit.snapshot"],
          projectId: "project-1",
          documentIds: ["main"],
        });
      },
    });
    await expect(
      http.resumeConnector("session-9", "connector-old"),
    ).resolves.toMatchObject({ agentToken: "fresh-bearer" });
  });
  it("rejects schema-invalid success payloads", async () => {
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () => jsonResponse(200, { ok: true, unexpected: true }),
    });
    await expect(
      http.circuit("s", "t", {
        apiVersion: "3.0",
        requestId: "req-1",
        operation: "capabilities",
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });
  it("tells an adapter older than the Editor where to update it", async () => {
    // A Project answer in a newer contract, with a field this one lacks.
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () =>
        jsonResponse(200, {
          apiVersion: "3.0",
          requestId: "req-1",
          operation: "read-project-code",
          ok: true,
          projectCode: "{}",
          structureRevision: 1,
          newerField: true,
        }),
    });
    await expect(
      http.projects("s", "t", {
        apiVersion: "3.0",
        requestId: "req-1",
        operation: "read-project-code",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      message: expect.stringContaining(
        `update it from ${BASE}/api/agent/mcp-manifest.json`,
      ),
    });
  });
  it("maps editor-offline and bare status codes to typed failures", async () => {
    const offline = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () =>
        jsonResponse(503, {
          ok: false,
          error: { code: "EDITOR_OFFLINE", message: "editor detached" },
        }),
    });
    await expect(
      offline.circuit("s", "t", {
        apiVersion: "3.0",
        requestId: "r",
        operation: "snapshot",
        documentId: "main",
      }),
    ).rejects.toMatchObject({
      code: "EDITOR_OFFLINE",
      category: "editor-offline",
    });

    const bare = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () => jsonResponse(500, {}),
    });
    await expect(
      bare.circuit("s", "t", {
        apiVersion: "3.0",
        requestId: "r",
        operation: "snapshot",
        documentId: "main",
      }),
    ).rejects.toMatchObject({ code: "HTTP_ERROR", httpStatus: 500 });
  });
  it("keeps an unclassified 503 distinct from a pre-dispatch refusal", async () => {
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () => jsonResponse(503, {}),
    });
    await expect(
      http.circuit("s", "t", {
        apiVersion: "3.0",
        requestId: "unknown",
        operation: "snapshot",
        documentId: "main",
      }),
    ).rejects.toMatchObject({ code: "HTTP_ERROR", httpStatus: 503 });
  });
  it("normalizes network failures", async () => {
    const http = new AgentHttpClient({
      baseUrl: BASE,
      fetch: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(
      http.circuit("s", "t", {
        apiVersion: "3.0",
        requestId: "r",
        operation: "snapshot",
        documentId: "main",
      }),
    ).rejects.toMatchObject({ code: "NETWORK_FAILURE", category: "network" });
  });
});
