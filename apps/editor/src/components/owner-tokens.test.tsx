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
  expiresAt: string | null;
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
        const { label, term } = JSON.parse(String(init!.body));
        const expiresAt = term === "never" ? null : "2027-02-04T10:00:00Z";
        tokens.push({
          id: "t1",
          label,
          createdAt: "2026-11-06T10:00:00Z",
          lastUsedAt: null,
          expiresAt,
        });
        return Response.json(
          { id: "t1", label, token: SECRET, expiresAt },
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
      "Copy it now; it won't be shown again. It works as you until Feb 4, 2027, or until you revoke it.",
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
        expiresAt: null,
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

  it("mints for the chosen term, 90 days unless changed, and warns before a token that never expires (#2831)", async () => {
    act(() => root.render(<OwnerTokensSection />));
    await settle();
    const term = byTestId("owner-token-term") as HTMLSelectElement;
    expect([...term.options].map((option) => option.textContent)).toEqual([
      "30 days",
      "90 days",
      "1 year",
      "No expiry",
    ]);
    expect(term.value).toBe("90d");
    expect(byTestId("owner-token-never")).toBeNull();
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({
      label: expect.any(String),
      term: "90d",
    });

    act(() => {
      term.value = "never";
      term.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(byTestId("owner-token-never")?.textContent).toContain(
      "works until you revoke it",
    );
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    expect(calls.filter((call) => call.method === "POST")[1]?.body).toEqual({
      label: expect.any(String),
      term: "never",
    });
    expect(byTestId("owner-token-created")?.textContent).toContain(
      "It works as you until you revoke it.",
    );
  });

  it("shows PowerShell and bash lines that set ANALOG_CANVAS_TOKEN and check it (#2831)", async () => {
    act(() => root.render(<OwnerTokensSection />));
    await settle();
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    const whoami = `${window.location.origin}/api/auth/whoami`;
    expect(byTestId("owner-token-powershell")?.textContent).toBe(
      `$env:ANALOG_CANVAS_TOKEN = "${SECRET}"\nInvoke-RestMethod ${whoami} -Headers @{ Authorization = "Bearer $env:ANALOG_CANVAS_TOKEN" }`,
    );
    expect(byTestId("owner-token-bash")?.textContent).toBe(
      `export ANALOG_CANVAS_TOKEN=${SECRET}\ncurl -H "Authorization: Bearer $ANALOG_CANVAS_TOKEN" ${whoami}`,
    );
    act(() => (byTestId("owner-token-dismiss") as HTMLButtonElement).click());
    expect(container.textContent).not.toContain(SECRET);
  });

  it("lists each token's expiry, marks one ending within a week, and an older token as having none (#2831)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    try {
      const row = (id: string, expiresAt: string | null) => ({
        id,
        label: id,
        createdAt: "2026-10-01T00:00:00Z",
        lastUsedAt: null,
        expiresAt,
      });
      tokens = [
        row("later", "2027-03-10T00:00:00Z"),
        row("soon", "2026-12-15T00:00:00Z"),
        row("ended", "2026-12-01T00:00:00Z"),
        row("legacy", null),
      ];
      act(() => root.render(<OwnerTokensSection />));
      await settle();
      const expiry = [
        ...container.querySelectorAll<HTMLElement>("[data-expiry]"),
      ].map((mark) => [mark.dataset.expiry, mark.textContent]);
      expect(expiry).toEqual([
        ["later", "expires Mar 10, 2027"],
        ["soon", "expires soon, Dec 15"],
        ["expired", "expired Dec 1"],
        ["never", "no expiry"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
