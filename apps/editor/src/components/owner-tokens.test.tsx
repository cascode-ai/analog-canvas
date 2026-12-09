// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultTokenLabel, OwnerTokensSection } from "./owner-tokens";

const SECRET = "acot_secret-value";
let root: Root;
let container: HTMLDivElement;
let calls: { method: string; url: string; body?: unknown }[];
let tokens: {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: null;
}[];
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  calls = [];
  tokens = [];
  writeText = vi.fn(async () => undefined);
  vi.stubGlobal("navigator", {
    platform: "MacIntel",
    clipboard: { writeText },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({
        method,
        url,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      if (method === "POST") {
        const { label } = JSON.parse(String(init!.body));
        tokens.push({
          id: "t1",
          label,
          createdAt: "2026-11-06T10:00:00Z",
          lastUsedAt: null,
        });
        return Response.json(
          { id: "t1", label, token: SECRET },
          { status: 201 },
        );
      }
      if (method === "DELETE") {
        tokens = tokens.filter((token) => !url.endsWith(token.id));
        return Response.json({ revoked: "t1" });
      }
      return Response.json({ tokens });
    }),
  );
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let round = 0; round < 4; round += 1) await act(async () => {});
};
const byTestId = (id: string) =>
  container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("the account's API token", () => {
  it("names a new token after this computer and today", () => {
    expect(defaultTokenLabel("MacIntel", "2026-11-06T09:00:00Z")).toBe(
      "Mac 2026-11-06",
    );
    expect(defaultTokenLabel("Win32", "2026-11-06T09:00:00Z")).toBe(
      "Windows 2026-11-06",
    );
  });

  it("shows a new token once, copies it on request, then lists it", async () => {
    act(() => root.render(<OwnerTokensSection owner />));
    await settle();
    expect((byTestId("owner-token-label") as HTMLInputElement).value).toMatch(
      /^Mac \d{4}-\d{2}-\d{2}$/u,
    );
    // No field waits for a token before one is made.
    expect(byTestId("owner-token-value")).toBeNull();
    const create = byTestId("owner-token-create") as HTMLButtonElement;
    expect(create.textContent).toBe("Create API token");
    act(() => create.click());
    await settle();
    expect(writeText).not.toHaveBeenCalled();
    const field = byTestId("owner-token-value") as HTMLInputElement;
    expect(field.value).toBe(SECRET);
    expect(field.readOnly).toBe(true);
    expect(byTestId("owner-token-created")?.textContent).toContain(
      "Copy it now; it won't be shown again. It edits as you until you revoke it.",
    );
    expect(byTestId("owner-token-created")?.textContent).toContain(
      "~/.config/analog-canvas/owner-token",
    );
    expect(byTestId("owner-token-list")?.textContent).toContain("never used");
    act(() => (byTestId("owner-token-copy") as HTMLButtonElement).click());
    await settle();
    expect(writeText).toHaveBeenCalledWith(SECRET);
    expect(byTestId("owner-token-copy")?.textContent).toBe("Copied");
  });

  it("keeps a token the clipboard refused on the page to select by hand", async () => {
    writeText.mockRejectedValueOnce(new Error("denied"));
    act(() => root.render(<OwnerTokensSection />));
    await settle();
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    act(() => (byTestId("owner-token-copy") as HTMLButtonElement).click());
    await settle();
    expect(calls.map((call) => call.method)).not.toContain("DELETE");
    expect(tokens).toHaveLength(1);
    expect((byTestId("owner-token-value") as HTMLInputElement).value).toBe(
      SECRET,
    );
    expect(byTestId("owner-token-failed")?.textContent).toContain(
      "Could not copy",
    );
  });

  it("removes the shown token when dismissed, and replaces it with the next one", async () => {
    act(() => root.render(<OwnerTokensSection />));
    await settle();
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    act(() => (byTestId("owner-token-dismiss") as HTMLButtonElement).click());
    expect(byTestId("owner-token-value")).toBeNull();
    expect(container.textContent).not.toContain(SECRET);
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    expect(
      container.querySelectorAll('[data-testid="owner-token-value"]'),
    ).toHaveLength(1);
  });

  it("says so when no token could be made", async () => {
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      init?.method === "POST"
        ? new Response(null, { status: 503 })
        : answer(url, init),
    );
    act(() => root.render(<OwnerTokensSection />));
    await settle();
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    expect(byTestId("owner-token-value")).toBeNull();
    expect(byTestId("owner-token-failed")?.textContent).toContain(
      "Could not make a token",
    );
  });

  it("keeps the shown token when the next one could not be made", async () => {
    act(() => root.render(<OwnerTokensSection />));
    await settle();
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      init?.method === "POST"
        ? new Response(null, { status: 503 })
        : answer(url, init),
    );
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    expect((byTestId("owner-token-value") as HTMLInputElement).value).toBe(
      SECRET,
    );
    expect(byTestId("owner-token-failed")?.textContent).toContain(
      "Could not make a token",
    );
  });

  it("revokes a listed token", async () => {
    tokens = [
      {
        id: "old",
        label: "Mac 2026-10-01",
        createdAt: "2026-10-01T00:00:00Z",
        lastUsedAt: null,
      },
    ];
    act(() => root.render(<OwnerTokensSection />));
    await settle();
    act(() => (byTestId("owner-token-revoke") as HTMLButtonElement).click());
    await settle();
    expect(calls).toContainEqual({
      method: "DELETE",
      url: "/api/auth/owner-tokens/old",
    });
    expect(byTestId("owner-token-list")).toBeNull();
  });
});
