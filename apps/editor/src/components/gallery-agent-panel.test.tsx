// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import GalleryAgentPanel from "./gallery-agent-panel";

function useClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
}

async function renderPanel(open = true) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<GalleryAgentPanel open={open} />));
  const button = (name: string) =>
    [...host.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === name,
    )!;
  return { host, root, button };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe("Gallery Agent panel", () => {
  it("copies the Claim-free start message with the task, and forgets Copied on close", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    useClipboard(writeText);
    const { host, root, button } = await renderPanel();
    await act(async () => button("Copy message").click());
    const message = writeText.mock.calls[0]![0];
    const origin = window.location.origin;
    expect(message).toContain(`Work in Analog Canvas at ${origin}.`);
    expect(message).toContain("open_canvas({})");
    expect(message).toContain(`${origin}/api/agent/mcp-manifest.json`);
    expect(message).toMatch(
      /Task: Find SKY130 OTAs with a public AC Testbench and link the sources\.$/u,
    );
    expect(message).not.toMatch(/Claim:|claimCode/u);
    expect(host.querySelector('[role="status"]')!.textContent).toBe("Copied");
    await act(async () => root.render(<GalleryAgentPanel open={false} />));
    expect(host.querySelector('[role="status"]')!.textContent).toBe("");
    await act(async () => root.unmount());
  });

  it("selects the whole message for a copy by hand when the browser refuses", async () => {
    useClipboard(async () => {
      throw new DOMException("Denied", "NotAllowedError");
    });
    const { host, root, button } = await renderPanel();
    expect(host.querySelector('[aria-label="Agent message"]')).toBeNull();
    await act(async () => button("Copy message").click());
    const text = host.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Agent message"]',
    )!;
    expect(text.readOnly).toBe(true);
    expect(text.value).toContain("open_canvas({})");
    expect(text.value).toMatch(/Task: Find SKY130 OTAs/u);
    expect([text.selectionStart, text.selectionEnd]).toEqual([
      0,
      text.value.length,
    ]);
    expect(host.querySelector('[role="alert"]')!.textContent).toContain(
      "Copy was blocked",
    );
    expect(host.querySelector('[role="status"]')!.textContent).toBe("");
    await act(async () => root.unmount());
  });
});
