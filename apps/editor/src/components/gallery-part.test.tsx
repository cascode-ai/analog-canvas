// @vitest-environment jsdom
import { act, Component, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { galleryPart } from "./gallery-part";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.restoreAllMocks());

/** The app's crash page, which takes the whole page. */
class CrashPage extends Component<{ children: ReactNode }> {
  override state = { crashed: false };
  static getDerivedStateFromError = () => ({ crashed: true });
  override render = () =>
    this.state.crashed ? "crash page" : this.props.children;
}

async function show(part: ReturnType<typeof galleryPart>) {
  // React reports every caught error; both cases here expect one.
  vi.spyOn(console, "error").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () =>
    root.render(
      createElement(CrashPage, null, "the wall", createElement(part)),
    ),
  );
  const text = document.body.textContent;
  await act(async () => root.unmount());
  host.remove();
  return text;
}

it("leaves the page up when a part's file cannot be fetched (#3172)", async () => {
  const text = await show(
    galleryPart(() => Promise.reject(new TypeError("Failed to fetch"))),
  );
  expect(text).toContain("the wall");
  expect(text).toContain("could not load");
});

it("leaves a part that breaks while it renders to the crash page", async () => {
  const broken = () => {
    throw new Error("broken");
  };
  expect(await show(galleryPart(async () => ({ default: broken })))).toBe(
    "crash page",
  );
});
