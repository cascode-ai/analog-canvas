// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEVICE_TRUST_PATH } from "@icm/agent-adapter/browser-launch";
import { AgentAccessSection } from "./agent-access";
import { defaultTokenLabel } from "./owner-tokens";

const SECRET = "acot_secret-value";
// The UI prints local calendar dates from the API's timestamps.
const localDay = (day: string) => new Date(day + "T12:00:00").toISOString();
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
let devices: {
  id: string;
  name?: string;
  trustedAt: number;
  lastUsedAt?: number;
}[];
/** Answers the device list with this status instead, while set. */
let devicesFail: number | null;
/** The next device list, read as asked, answers only once this settles. */
let devicesGate: Promise<void> | null;
/** Device revocations fail while set. */
let revokeFails: boolean;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  calls = [];
  tokens = [];
  devices = [];
  devicesFail = null;
  devicesGate = null;
  revokeFails = false;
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
      if (url.startsWith(DEVICE_TRUST_PATH)) {
        if (method === "DELETE") {
          if (revokeFails) return new Response(null, { status: 503 });
          devices = devices.filter((device) => !url.endsWith(device.id));
          return new Response(null, { status: 204 });
        }
        const answer = devicesFail
          ? new Response(null, { status: devicesFail })
          : Response.json({ devices });
        const gate = devicesGate;
        devicesGate = null;
        if (gate) await gate;
        return answer;
      }
      if (method === "POST") {
        const { label, term } = JSON.parse(String(init!.body));
        const expiresAt = term === "never" ? null : localDay("2027-02-04");
        const id = "t" + (tokens.length + 1);
        tokens.push({
          id,
          label,
          createdAt: "2026-11-06T10:00:00Z",
          lastUsedAt: null,
          expiresAt,
        });
        return Response.json(
          { id, label, token: SECRET, expiresAt },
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

describe("Settings › Agent access", () => {
  it("names a new token after this computer and today", () => {
    expect(defaultTokenLabel("MacIntel", "2026-11-06T09:00:00Z")).toBe(
      "Mac 2026-11-06",
    );
    expect(defaultTokenLabel("Win32", "2026-11-06T09:00:00Z")).toBe(
      "Windows 2026-11-06",
    );
  });

  it("shows a new token once, copies it on request, then lists it", async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 10, 6) });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    act(() => root.render(<AgentAccessSection withTokens owner />));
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
    expect(byTestId("agent-access-list")?.textContent).toContain("never used");
    act(() => (byTestId("owner-token-copy") as HTMLButtonElement).click());
    await settle();
    expect(writeText).toHaveBeenCalledWith(SECRET);
    expect(byTestId("owner-token-copy")?.textContent).toBe("Copied");
  });

  it("keeps a token the clipboard refused on the page to select by hand", async () => {
    writeText.mockRejectedValueOnce(new Error("denied"));
    act(() => root.render(<AgentAccessSection withTokens />));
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
    act(() => root.render(<AgentAccessSection withTokens />));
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
    act(() => root.render(<AgentAccessSection withTokens />));
    await settle();
    act(() => (byTestId("owner-token-create") as HTMLButtonElement).click());
    await settle();
    expect(byTestId("owner-token-value")).toBeNull();
    expect(byTestId("owner-token-failed")?.textContent).toContain(
      "Could not make a token",
    );
  });

  it("keeps the shown token when the next one could not be made", async () => {
    act(() => root.render(<AgentAccessSection withTokens />));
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
    act(() => root.render(<AgentAccessSection withTokens />));
    await settle();
    act(() => (byTestId("agent-access-revoke") as HTMLButtonElement).click());
    await settle();
    expect(calls).toContainEqual({
      method: "DELETE",
      url: "/api/auth/owner-tokens/old",
    });
    expect(byTestId("agent-access-list")).toBeNull();
    expect(byTestId("agent-access")?.textContent).toContain(
      "No trusted devices or API tokens.",
    );
  });

  it("mints for the chosen term, 90 days unless changed, and warns before a token that never expires (#2831)", async () => {
    act(() => root.render(<AgentAccessSection withTokens />));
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
    act(() => root.render(<AgentAccessSection withTokens />));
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
    vi.setSystemTime(new Date("2026-12-10T12:00:00"));
    try {
      const row = (id: string, expiresAt: string | null) => ({
        id,
        label: id,
        createdAt: localDay("2026-10-01"),
        lastUsedAt: null,
        expiresAt,
      });
      tokens = [
        row("later", localDay("2027-03-10")),
        row("soon", localDay("2026-12-15")),
        row("ended", localDay("2026-12-01")),
        row("legacy", null),
      ];
      act(() => root.render(<AgentAccessSection withTokens />));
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

  const rows = () =>
    [...container.querySelectorAll<HTMLElement>("[data-access-kind]")].map(
      (row) => [row.dataset.accessKind, row.textContent],
    );

  it("lists trusted devices and API tokens together as Settings opens, each with what it is, its dates and Revoke (#2833)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T12:00:00"));
    try {
      devices = [
        {
          id: "d".repeat(64),
          name: "Lab PC (Linux)",
          trustedAt: Date.parse("2026-12-01T09:00:00"),
          lastUsedAt: Date.parse("2026-12-09T09:00:00"),
        },
        { id: "e".repeat(64), trustedAt: Date.parse("2026-11-20T09:00:00") },
      ];
      tokens = [
        {
          id: "ci",
          label: "CI",
          createdAt: localDay("2026-10-01"),
          lastUsedAt: null,
          expiresAt: localDay("2026-12-15"),
        },
      ];
      act(() => root.render(<AgentAccessSection withTokens />));
      await settle();
      expect(byTestId("agent-access")?.querySelector("h3")?.textContent).toBe(
        "Agent access",
      );
      // Nothing to click before the list shows.
      expect(container.textContent).not.toContain("Show trusted devices");
      expect(rows()).toEqual([
        [
          "device",
          "Lab PC (Linux)Device · trusted Dec 1 · last used Dec 9Revoke",
        ],
        ["device", "Device eeeeeeeeDevice · trusted Nov 20 · never usedRevoke"],
        [
          "api-token",
          "CIAPI token · made Oct 1 · never used · expires soon, Dec 15Revoke",
        ],
      ]);
      // The form to make a token sits below the list.
      const list = byTestId("agent-access-list")!;
      const form = byTestId("owner-token-create")!;
      expect(
        list.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes a device and a token, each refreshing the list (#2833)", async () => {
    devices = [{ id: "d".repeat(64), name: "Lab PC", trustedAt: 0 }];
    tokens = [
      {
        id: "ci",
        label: "CI",
        createdAt: "2026-10-01T00:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
      },
    ];
    act(() => root.render(<AgentAccessSection withTokens />));
    await settle();
    const revoke = (kind: string) =>
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            `[data-access-kind="${kind}"] [data-testid="agent-access-revoke"]`,
          )!
          .click(),
      );
    revoke("device");
    await settle();
    expect(calls).toContainEqual({
      method: "DELETE",
      url: `${DEVICE_TRUST_PATH}/${"d".repeat(64)}`,
    });
    expect(rows().map(([kind]) => kind)).toEqual(["api-token"]);
    revoke("api-token");
    await settle();
    expect(calls).toContainEqual({
      method: "DELETE",
      url: "/api/auth/owner-tokens/ci",
    });
    expect(rows()).toEqual([]);
  });

  it("shows an AI account its devices but no token part (#2833)", async () => {
    devices = [{ id: "d".repeat(64), name: "Lab PC", trustedAt: 0 }];
    act(() => root.render(<AgentAccessSection withTokens={false} />));
    await settle();
    expect(rows().map(([kind]) => kind)).toEqual(["device"]);
    expect(byTestId("owner-tokens")).toBeNull();
    expect(byTestId("owner-token-create")).toBeNull();
    expect(calls.map((call) => call.url)).not.toContain(
      "/api/auth/owner-tokens",
    );
  });

  it("offers a retry instead of part of the list when it cannot be read whole (#2833)", async () => {
    tokens = [
      {
        id: "ci",
        label: "CI",
        createdAt: "2026-10-01T00:00:00Z",
        lastUsedAt: null,
        expiresAt: null,
      },
    ];
    // One region of the device list is unavailable.
    devicesFail = 503;
    act(() => root.render(<AgentAccessSection withTokens />));
    await settle();
    expect(rows()).toEqual([]);
    const failure = byTestId("agent-access-failed")!;
    expect(failure.textContent).toContain("Could not read Agent access");
    // A read on opening Settings says so quietly; it is no alert.
    expect(failure.getAttribute("role")).toBe("status");
    devicesFail = null;
    act(() => failure.querySelector<HTMLButtonElement>("button")!.click());
    await settle();
    expect(byTestId("agent-access-failed")).toBeNull();
    expect(rows().map(([kind]) => kind)).toEqual(["api-token"]);
  });

  const revokeButtons = () => [
    ...container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="agent-access-revoke"]',
    ),
  ];
  const deferred = () => {
    let release!: () => void;
    const settled = new Promise<void>((resolve) => (release = resolve));
    return { settled, release };
  };

  it("keeps a device listed and says so when its revocation fails (#2833)", async () => {
    devices = [{ id: "d".repeat(64), name: "Lab PC", trustedAt: 0 }];
    act(() => root.render(<AgentAccessSection withTokens />));
    await settle();
    revokeFails = true;
    act(() => revokeButtons()[0]!.click());
    await settle();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not revoke it. Try again.",
    );
    expect(rows().map(([kind]) => kind)).toEqual(["device"]);
    expect(revokeButtons()[0]!.disabled).toBe(false);
  });

  it("keeps Revoke off until the list is read again after a revocation (#2833)", async () => {
    devices = [
      { id: "d".repeat(64), name: "Lab PC", trustedAt: 0 },
      { id: "e".repeat(64), name: "Laptop", trustedAt: 0 },
    ];
    act(() => root.render(<AgentAccessSection withTokens />));
    await settle();
    const read = deferred();
    devicesGate = read.settled;
    act(() => revokeButtons()[0]!.click());
    await settle();
    // Revoked, but the list is still being read.
    expect(revokeButtons().map((button) => button.disabled)).toEqual([
      true,
      true,
    ]);
    read.release();
    await settle();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]![1]).toMatch(/^LaptopDevice · /u);
    expect(revokeButtons()[0]!.disabled).toBe(false);
  });

  it("never lets an earlier, slower read bring back a revoked row (#2833)", async () => {
    devices = [{ id: "d".repeat(64), name: "Lab PC", trustedAt: 0 }];
    act(() => root.render(<AgentAccessSection withTokens />));
    await settle();
    // Making a token reads the list again; that read answers late, with the
    // device still in it.
    const read = deferred();
    devicesGate = read.settled;
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="owner-token-create"]')!
        .click(),
    );
    await settle();
    act(() => revokeButtons()[0]!.click());
    await settle();
    expect(rows().map(([kind]) => kind)).toEqual(["api-token"]);
    read.release();
    await settle();
    expect(rows().map(([kind]) => kind)).toEqual(["api-token"]);
  });

  it("tells an AI account with no devices that it has none (#2833)", async () => {
    act(() => root.render(<AgentAccessSection withTokens={false} />));
    await settle();
    expect(byTestId("agent-access")?.textContent).toContain(
      "No trusted devices.",
    );
    expect(byTestId("agent-access")?.textContent).not.toContain("API token");
  });
});
