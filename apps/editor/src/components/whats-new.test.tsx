// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChangeLogPage } from "./change-log-page";
import { GalleryChrome } from "./gallery-chrome";
import { ProductNavigation } from "./product-navigation";
import { LATEST_CHANGE_DATE, markWhatsNewRead } from "./whats-new";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// Node 25 has a localStorage of its own, unusable without a file, and Vitest
// leaves it in jsdom's place.
declare const jsdom: { window: Window };

const READ = "icm.whatsnew.seen";
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const show = (element: React.ReactNode) => act(() => root.render(element));
const brand = () => host.querySelector<HTMLButtonElement>(".product-brand")!;
const link = () => host.querySelector<HTMLAnchorElement>(".gallery-whats-new");
const item = () => host.querySelector<HTMLAnchorElement>(".whats-new-item")!;
const dot = (element: Element | null) =>
  element?.querySelector(":scope > .whats-new-dot") ?? null;

describe("What's new's dot", () => {
  it("shows nothing on a first visit, which notes the newest day", () => {
    show(<GalleryChrome showWhatsNew />);
    expect(host.querySelectorAll(".whats-new-dot")).toHaveLength(0);
    expect(localStorage.getItem(READ)).toBe(LATEST_CHANGE_DATE);
    expect(link()!.getAttribute("href")).toBe("/changelog");
    expect(link()!.getAttribute("aria-label")).toBe("What's new");
    expect(item().getAttribute("href")).toBe("/changelog");
  });

  it("marks the Gallery's What's new link, not the brand, for a returning visitor", () => {
    localStorage.setItem(READ, "2026-01-01");
    show(<GalleryChrome showWhatsNew />);
    expect(dot(link())).not.toBeNull();
    expect(link()!.getAttribute("aria-label")).toBe("What's new, unread");
    expect(dot(brand())).toBeNull();
    expect(brand().getAttribute("aria-label")).toBe("Analog Canvas menu");
    expect(dot(item())).not.toBeNull();
  });

  it("marks the brand where the header has no What's new link", () => {
    localStorage.setItem(READ, "2026-01-01");
    show(<ProductNavigation />);
    expect(dot(brand())).not.toBeNull();
    expect(brand().getAttribute("aria-label")).toBe(
      "Analog Canvas menu, What's new unread",
    );
  });

  it("clears every dot once What's new is read", () => {
    localStorage.setItem(READ, "2026-01-01");
    show(<GalleryChrome />);
    expect(host.querySelectorAll(".whats-new-dot")).toHaveLength(2);
    act(markWhatsNewRead);
    expect(host.querySelectorAll(".whats-new-dot")).toHaveLength(0);
    expect(localStorage.getItem(READ)).toBe(LATEST_CHANGE_DATE);
  });

  it("leaves What's new itself without a dot, marking it read", () => {
    localStorage.setItem(READ, "2026-01-01");
    show(<ChangeLogPage />);
    expect(host.querySelectorAll(".whats-new-dot")).toHaveLength(0);
    expect(localStorage.getItem(READ)).toBe(LATEST_CHANGE_DATE);
  });

  it("names the unread menu item for screen readers", () => {
    localStorage.setItem(READ, "2026-01-01");
    show(<ProductNavigation />);
    expect(item().getAttribute("aria-label")).toMatch(/^What's new, unread, /);
  });

  it("stays away for a visitor who read the newest day", () => {
    localStorage.setItem(READ, LATEST_CHANGE_DATE);
    show(<GalleryChrome showWhatsNew />);
    expect(host.querySelectorAll(".whats-new-dot")).toHaveLength(0);
  });
});
