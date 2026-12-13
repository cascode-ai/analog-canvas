// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MyDuplicateCheck } from "./my-duplicate-check";
import type { MyCircuitDuplicateReport } from "../my-circuit-duplicates";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class FakeWorker<Report = MyCircuitDuplicateReport> {
  onmessage: ((event: MessageEvent<Report>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  emit(report: Report) {
    this.onmessage?.({ data: report } as MessageEvent<Report>);
  }
}

describe("MyDuplicateCheck (#2742)", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  function render(worker: FakeWorker) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        createElement(MyDuplicateCheck, {
          createWorker: () => worker as unknown as Worker,
        }),
      );
    });
    return container;
  }

  it("runs a personal duplicate scan in the Worker and displays matching shelf and published circuits", () => {
    const worker = new FakeWorker();
    const el = render(worker);
    const button = el.querySelector<HTMLButtonElement>(
      '[data-testid="my-check-duplicates"]',
    )!;
    act(() => button.click());
    expect(worker.posted).toEqual([{ type: "my-duplicates" }]);

    act(() => {
      worker.emit({
        scanned: 1,
        total: 3,
        comparable: 1,
        groups: [],
        uncheckable: [],
        complete: false,
      });
    });
    expect(
      el.querySelector('[data-testid="my-duplicates-status"]')?.textContent,
    ).toContain("Checking your circuits… 1/3");

    act(() => {
      worker.emit({
        scanned: 3,
        total: 3,
        comparable: 2,
        groups: [
          [
            {
              key: "shelf:p1",
              kind: "shelf",
              id: "p1",
              name: "Bandgap Draft",
              date: "2026-12-10T10:00:00.000Z",
              revision: 4,
            },
            {
              key: "published:g1",
              kind: "published",
              id: "g1",
              name: "Bandgap Published",
              date: "2026-12-09T10:00:00.000Z",
              previewRevision: "r2",
              status: "public",
            },
          ],
        ],
        uncheckable: [
          {
            item: {
              key: "shelf:p2",
              kind: "shelf",
              id: "p2",
              name: "Empty scratch",
              date: "2026-12-08T10:00:00.000Z",
              revision: 1,
            },
            reason: "Circuit has no devices",
          },
        ],
        complete: true,
      });
    });

    expect(worker.terminated).toBe(true);
    expect(
      el.querySelector('[data-testid="my-duplicates-status"]')?.textContent,
    ).toContain("3 of your circuits checked · 1 extra copy in 1 group");
    const shelfLink = el.querySelector<HTMLAnchorElement>(
      '[data-testid="my-duplicate-item-shelf-p1"] a',
    );
    const pubLink = el.querySelector<HTMLAnchorElement>(
      '[data-testid="my-duplicate-item-published-g1"] a',
    );
    expect(shelfLink?.getAttribute("href")).toBe("/editor?project=p1");
    expect(pubLink?.getAttribute("href")).toBe("/g/g1");
    expect(el.textContent).toContain("Empty scratch");
    expect(el.textContent).toContain("Circuit has no devices");
  });

  it("terminates an in-flight Worker on Cancel and surfaces scan errors", () => {
    const worker = new FakeWorker();
    const el = render(worker);
    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="my-check-duplicates"]',
      )!.click();
    });
    const cancel = [...el.querySelectorAll("button")].find(
      (btn) => btn.textContent === "Cancel",
    )!;
    act(() => cancel.click());
    expect(worker.terminated).toBe(true);

    const worker2 = new FakeWorker();
    const spy = vi.fn(() => worker2 as unknown as Worker);
    act(() => {
      root!.render(createElement(MyDuplicateCheck, { createWorker: spy }));
    });
    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="my-check-duplicates"]',
      )!.click();
    });
    act(() => {
      worker2.emit({
        scanned: 0,
        total: null,
        comparable: 0,
        groups: [],
        uncheckable: [],
        complete: false,
        error: "Sign in to check your circuits for duplicates.",
      });
    });
    expect(
      el.querySelector('[data-testid="my-duplicates-error"]')?.textContent,
    ).toContain("Sign in");
  });
});
