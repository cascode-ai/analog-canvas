import { describe, expect, it } from "vitest";
import { AgentHttpClient } from "@icm/agent-client";
import {
  countedToolCall,
  currentToolCall,
  toolTextTokens,
} from "./tool-call-statistics.js";

/** The relay's tool headers on each request, in order. */
function relay(arrives = (_path: string) => true) {
  const seen: { path: string; call: string | null; text: string | null }[] = [];
  const http = new AgentHttpClient({
    baseUrl: "https://relay.test",
    currentToolCall,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      const path = new URL(String(input)).pathname;
      if (!arrives(path)) throw new TypeError("fetch failed");
      seen.push({
        path,
        call: headers.get("x-agent-tool-call"),
        text: headers.get("x-agent-tool-text"),
      });
      return Response.json({ ok: true, operations: [] });
    },
  });
  return { http, seen };
}

// Fixed samples and their o200k_base counts, from js-tiktoken 1.0.21.
const PLACE = { circuit: "Place a 1k resistor between net vin and net out." }; // 18
const PLACED = "Placed R1 (1k) from vin to out; revision 12."; // 16
const READ = { documentId: "main", detail: "summary" }; // 10
const READ_OUT = "Document main: 3 instances, 2 nets, no warnings."; // 14
/** A tool-text header without its adapter id, which is checked apart. */
const totals = (header: string | null) => header?.split(",").slice(1).join(",");
const adapterOf = (header: string | null) => header?.split(",")[0];
const text = (value: string) => ({
  content: [{ type: "text" as const, text: value }],
});

describe("MCP tool-call statistics (#2795)", () => {
  it("estimates tool text in o200k_base tokens, images left out", async () => {
    expect(await toolTextTokens(PLACE, text(PLACED))).toEqual({
      input: 18,
      output: 16,
    });
    expect(
      await toolTextTokens(READ, {
        content: [
          { type: "text", text: READ_OUT },
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ],
      }),
    ).toEqual({ input: 10, output: 14 });
  });

  it("names each call on every request it makes, and sends the session's completed tool text", async () => {
    const { http, seen } = relay();
    await countedToolCall(PLACE, async () => {
      await http.activity("s1", "t");
      await http.activity("s1", "t");
      return text(PLACED);
    });
    await countedToolCall(READ, async () => {
      await http.activity("s1", "t");
      await http.activity("s2", "t");
      return text(READ_OUT);
    });
    // Outside any tool call, as the HTTP CLI makes them.
    await http.activity("s1", "t");
    await http.activity("s2", "t");

    const [first, again, second, other, after, otherAfter] = seen;
    expect(first!.call).toMatch(/^[0-9a-f-]{36}$/u);
    expect(again!.call).toBe(first!.call);
    expect(second!.call).toMatch(/^[0-9a-f-]{36}$/u);
    expect(second!.call).not.toBe(first!.call);
    expect(other!.call).toBe(second!.call);
    expect(after!.call).toBeNull();
    // Running totals of completed calls, per relay session, under one id
    // for this adapter's client.
    const adapter = adapterOf(first!.text);
    expect(adapter).toMatch(/^[0-9a-f-]{36}$/u);
    expect(seen.every(({ text }) => adapterOf(text) === adapter)).toBe(true);
    expect(seen.map(({ path, text }) => [path, totals(text)])).toEqual([
      ["/api/agent/sessions/s1/activity", "0,0"],
      ["/api/agent/sessions/s1/activity", "0,0"],
      ["/api/agent/sessions/s1/activity", "18,16"],
      ["/api/agent/sessions/s2/activity", "0,0"],
      ["/api/agent/sessions/s1/activity", "28,30"],
      ["/api/agent/sessions/s2/activity", "10,14"],
    ]);
    expect(otherAfter!.call).toBeNull();
  });

  it("starts a restarted adapter's totals under a new id, so the relay counts them afresh", async () => {
    const before = relay();
    await countedToolCall(PLACE, async () => {
      await before.http.activity("s1", "t");
      return text(PLACED);
    });
    await before.http.activity("s1", "t");
    const after = relay();
    await after.http.activity("s1", "t");
    const [, last] = before.seen;
    const [restarted] = after.seen;
    expect(totals(last!.text)).toBe("18,16");
    expect(totals(restarted!.text)).toBe("0,0");
    expect(adapterOf(restarted!.text)).not.toBe(adapterOf(last!.text));
  });

  it("counts a failed call's arguments, and nothing of a request that never arrived", async () => {
    const { http, seen } = relay((path) => !path.includes("/lost/"));
    await expect(
      countedToolCall(PLACE, async () => {
        await http.activity("s1", "t");
        throw new Error("internal");
      }),
    ).rejects.toThrow("internal");
    await countedToolCall(READ, async () => {
      await http.activity("lost", "t").catch(() => undefined);
      return text(READ_OUT);
    });
    await http.activity("s1", "t");
    await http.activity("lost", "t").catch(() => undefined);
    expect(seen.map(({ path, text }) => [path, totals(text)])).toEqual([
      ["/api/agent/sessions/s1/activity", "0,0"],
      ["/api/agent/sessions/s1/activity", "18,0"],
    ]);
  });

  it("counts nothing of a call that reached no relay session", async () => {
    const { http, seen } = relay();
    await countedToolCall(PLACE, async () => text(PLACED));
    await http.activity("s1", "t");
    expect(seen).toEqual([
      {
        path: "/api/agent/sessions/s1/activity",
        call: null,
        text: expect.stringMatching(/^[0-9a-f-]{36},0,0$/u),
      },
    ]);
  });

  it("sends no tool headers from a client without the hook", async () => {
    const headers: Headers[] = [];
    const http = new AgentHttpClient({
      baseUrl: "https://relay.test",
      fetch: async (_input, init) => {
        headers.push(new Headers(init?.headers));
        return Response.json({ ok: true, operations: [] });
      },
    });
    await countedToolCall(PLACE, async () => {
      await http.activity("s1", "t");
      return text(PLACED);
    });
    expect(headers[0]!.has("x-agent-tool-call")).toBe(false);
    expect(headers[0]!.has("x-agent-tool-text")).toBe(false);
  });
});
