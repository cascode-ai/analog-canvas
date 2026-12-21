// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { AccountPage } from "./account-page";

it("keeps a new display name to try again when the site did not take it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/account?tab=settings");
  const user = {
    id: "u1",
    displayName: "Kai",
    email: "kai@example.com",
    provider: "github",
    role: "user",
    isAdmin: false,
  };
  let refuse = true;
  const names: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      if (String(input) !== "/api/auth/profile")
        return Response.json({ error: "unauthorized" }, { status: 401 });
      const { displayName } = JSON.parse(String(init!.body)) as {
        displayName: string;
      };
      names.push(displayName);
      return refuse
        ? Response.json(
            { error: "session-region-unavailable" },
            { status: 503 },
          )
        : Response.json({ user: { ...user, displayName } });
    }),
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const find = <T extends HTMLElement>(testId: string) =>
    host.querySelector<T>(`[data-testid="${testId}"]`);
  try {
    await act(async () =>
      root.render(
        createElement(AccountPage, {
          initial: Promise.resolve({
            providers: { github: true, google: false, email: false },
            user,
          }),
        }),
      ),
    );
    await act(async () => find("account-rename")!.click());
    const input = find<HTMLInputElement>("account-rename-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "Kai Chen");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = () => act(async () => input.form!.requestSubmit());
    await save();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Could not save your display name. Try again.",
    );
    expect(find<HTMLInputElement>("account-rename-input")!.value).toBe(
      "Kai Chen",
    );
    expect(find("account-menu-name")!.textContent).toBe("Kai");

    refuse = false;
    await save();
    expect(find("account-rename-input")).toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(find("account-menu-name")!.textContent).toBe("Kai Chen");
    expect(names).toEqual(["Kai Chen", "Kai Chen"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    window.history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  }
});
