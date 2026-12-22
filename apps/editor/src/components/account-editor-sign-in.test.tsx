// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { ACCOUNT_CHANGED_EVENT, AccountMenu } from "./account";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("signs in beside an open drawing without leaving the page (#3171)", async () => {
  let user: object | null = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      switch (String(input)) {
        case "/api/auth/providers":
          return Response.json({ github: false, google: false, email: true });
        case "/api/auth/email/start":
          return Response.json({ ok: true }, { status: 202 });
        case "/api/auth/email/verify":
          user = {
            id: "a",
            displayName: "Ada",
            email: null,
            provider: "email",
            role: "user",
            isAdmin: false,
          };
          return Response.json({ ok: true });
        default:
          return Response.json({ user });
      }
    }),
  );
  const changed = vi.fn();
  window.addEventListener(ACCOUNT_CHANGED_EVENT, changed);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(createElement(AccountMenu, { inEditor: true })),
  );
  const field = async (id: string) => {
    let found: HTMLInputElement | null = null;
    await vi.waitFor(async () => {
      await act(async () => {});
      found = host.querySelector(`[data-testid="${id}"]`);
      expect(found).not.toBeNull();
    });
    return found!;
  };
  const type = async (id: string, value: string) => {
    const input = await field(id);
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.form!.requestSubmit());
  };
  await type("signin-email-input", "ada@example.test");
  await type("signin-code-input", "123456");
  await vi.waitFor(() => expect(host.textContent).toContain("Ada"));
  expect(changed).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("closes the sign-in panel on Escape or a press elsewhere (#3177)", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      Response.json(
        String(input) === "/api/auth/providers"
          ? { github: true, google: false, email: true }
          : { user: null },
      ),
    ),
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(AccountMenu, {})));
  const panel = () => host.querySelector("details")!;
  await vi.waitFor(() => expect(panel()).not.toBeNull());
  const press = (target: Element, event: Event) => {
    panel().open = true;
    target.dispatchEvent(event);
    return panel().open;
  };
  const down = () => new Event("pointerdown", { bubbles: true });
  const input = panel().querySelector("input")!;
  expect(press(input, down())).toBe(true);
  expect(press(document.body, down())).toBe(false);
  expect(
    press(
      input,
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  ).toBe(false);
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
