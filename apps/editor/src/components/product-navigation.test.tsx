// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DiscordLink } from "./product-navigation";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// Node 25 has a localStorage of its own, unusable without a file, and Vitest
// leaves it in jsdom's place.
declare const jsdom: { window: Window };

const INVITE = "https://discord.gg/example";
const CHANNEL = "https://discord.com/channels/12/34";
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.clear();
  document.head.innerHTML =
    '<meta name="canvas-discord-invite" content="example" />' +
    '<meta name="canvas-discord-channel" content="12/34" />';
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.head.innerHTML = "";
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = () =>
  act(() =>
    root.render(
      <>
        <DiscordLink>Discord</DiscordLink>
        <DiscordLink join>Join</DiscordLink>
      </>,
    ),
  );
const addresses = () =>
  [...host.querySelectorAll("a")].map((link) => link.getAttribute("href"));
function press(index: number, type: string, button = 0) {
  const link = host.querySelectorAll("a")[index]!;
  act(() => {
    link.dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, button }),
    );
  });
  const followed = link.getAttribute("href");
  act(() => {
    vi.runAllTimers();
  });
  return followed;
}

describe("DiscordLink", () => {
  it("follows the invite once, then the channel; Join keeps the invite", () => {
    show();
    expect(addresses()).toEqual([INVITE, INVITE]);
    expect(press(0, "click")).toBe(INVITE);
    expect(addresses()).toEqual([CHANNEL, INVITE]);
  });

  it("counts an invite opened from Join or by a middle click", () => {
    show();
    press(1, "auxclick", 2);
    expect(addresses()).toEqual([INVITE, INVITE]);
    press(1, "auxclick", 1);
    expect(addresses()).toEqual([CHANNEL, INVITE]);
  });

  it("follows an invite opened in another tab", () => {
    show();
    localStorage.setItem("icm.discord.invite-opened", "1");
    act(() => {
      window.dispatchEvent(new Event("storage"));
    });
    expect(addresses()).toEqual([CHANNEL, INVITE]);
  });

  it("keeps the invite on a host that names no channel", () => {
    document.querySelector('meta[name="canvas-discord-channel"]')!.remove();
    show();
    press(0, "click");
    expect(addresses()).toEqual([INVITE, INVITE]);
  });

  it("keeps the invite in a browser without usable storage", () => {
    vi.stubGlobal("localStorage", undefined);
    show();
    press(0, "click");
    expect(addresses()).toEqual([INVITE, INVITE]);
  });
});
