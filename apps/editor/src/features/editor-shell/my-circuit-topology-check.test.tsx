// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { createEmptyProject } from "@icm/model";
import { GalleryTopologyCheck } from "./gallery-topology-check";
import type { MyCircuitTopologyMatchReport } from "../../my-circuit-duplicates";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class FakeWorker {
  onmessage:
    ((event: MessageEvent<MyCircuitTopologyMatchReport>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  postMessage(message: unknown) {
    this.posted.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  emit(report: MyCircuitTopologyMatchReport) {
    this.onmessage?.({
      data: report,
    } as MessageEvent<MyCircuitTopologyMatchReport>);
  }
}

describe("Check My Circuits in GalleryTopologyCheck (#2742)", () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    root = null;
    container = null;
  });

  function renderCheck(
    project: ReturnType<typeof createEmptyProject>,
    worker: FakeWorker,
  ) {
    if (!container) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    act(() => {
      root!.render(
        createElement(GalleryTopologyCheck, {
          project,
          excludeProjectId: "p-current",
          excludeGalleryEntryId: "g-current",
          createMyWorker: () => worker as unknown as Worker,
        }),
      );
    });
    return container;
  }

  it("checks the current Cell, surfaces omitted/limited/uncheckable counts, and hides stale results on Project switch", () => {
    const worker = new FakeWorker();
    const project = createEmptyProject("p-current", "Current");
    const el = renderCheck(project, worker);
    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="my-circuits-find-similar"]',
      )!.click();
    });
    expect(worker.posted).toEqual([
      {
        type: "my-topology",
        project,
        excludeProjectId: "p-current",
        excludeGalleryEntryId: "g-current",
      },
    ]);
    act(() => {
      worker.emit({
        scanned: 5,
        total: 5,
        comparable: 4,
        exactMatches: 1,
        limitedComparisons: 1,
        omittedMatches: 2,
        uncheckable: 1,
        complete: true,
        matches: [
          {
            entry: {
              key: "shelf:p-old",
              kind: "shelf",
              id: "p-old",
              name: "Older Bandgap",
              date: "2026-12-01T00:00:00.000Z",
              revision: 2,
            },
            exact: true,
            netlistMatch: "equal",
            similarity: 1,
            structureSimilarity: 1,
            parameterSimilarity: 1,
            matchedDevices: 2,
            sourceDevices: 2,
            targetDevices: 2,
            limited: true,
            pairs: [],
          },
        ],
      });
    });
    expect(worker.terminated).toBe(true);
    expect(
      el.querySelector('[data-testid="my-circuits-topology-status"]')
        ?.textContent,
    ).toContain("1 exact topology match among your circuits");
    expect(
      el.querySelector('[data-testid="my-circuits-topology-omitted"]')
        ?.textContent,
    ).toContain("2 lower-ranked results omitted");
    expect(
      el.querySelector('[data-testid="my-circuits-topology-limited"]')
        ?.textContent,
    ).toContain("1 comparisons reached the search budget");
    expect(
      el.querySelector('[data-testid="my-circuits-topology-uncheckable"]')
        ?.textContent,
    ).toContain("1 of your circuits could not be fully compared");
    expect(
      el.querySelector('[data-testid="my-circuits-topology-results"]')
        ?.textContent,
    ).toContain("Search limit reached");
    const link = el.querySelector<HTMLAnchorElement>(
      '[data-testid="my-circuits-topology-results"] a',
    );
    expect(link?.getAttribute("href")).toBe("/editor?project=p-old");

    // Switching to a different Project hides the previous Project's matches.
    renderCheck(createEmptyProject("p-other", "Other"), worker);
    expect(
      el.querySelector('[data-testid="my-circuits-topology-snapshot"]')
        ?.textContent,
    ).toContain("another Project or Cell");
    expect(
      el.querySelector('[data-testid="my-circuits-topology-results"]'),
    ).toBeNull();
  });

  it("shows a cancelled status when stopped mid-scan and demotes historical errors from role=alert", () => {
    const worker = new FakeWorker();
    const project = createEmptyProject("p-current", "Current");
    const el = renderCheck(project, worker);
    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="my-circuits-find-similar"]',
      )!.click();
    });
    act(() => {
      worker.emit({
        scanned: 2,
        total: 6,
        comparable: 2,
        uncheckable: 0,
        complete: false,
        matches: [],
      });
    });
    const cancel = [...el.querySelectorAll("button")].find(
      (btn) => btn.textContent === "Cancel",
    )!;
    act(() => cancel.click());
    expect(worker.terminated).toBe(true);
    expect(
      el.querySelector('[data-testid="my-circuits-topology-status"]')
        ?.textContent,
    ).toContain("Scan cancelled (2 / 6 of your circuits checked).");

    const worker2 = new FakeWorker();
    renderCheck(project, worker2);
    act(() => {
      el.querySelector<HTMLButtonElement>(
        '[data-testid="my-circuits-find-similar"]',
      )!.click();
    });
    act(() => {
      worker2.emit({
        scanned: 0,
        total: 0,
        comparable: 0,
        uncheckable: 0,
        complete: true,
        matches: [],
        sourceError: "Circuit has no devices",
      });
    });
    expect(
      el.querySelector(
        '[data-testid="my-circuits-topology-panel"] [role="alert"]',
      )?.textContent,
    ).toContain("Circuit has no devices");

    const edited = structuredClone(project);
    edited.name = "Edited";
    renderCheck(edited, worker2);
    expect(
      el.querySelector(
        '[data-testid="my-circuits-topology-panel"] [role="alert"]',
      ),
    ).toBeNull();
    expect(
      el.querySelector('[data-testid="my-circuits-topology-panel"]')
        ?.textContent,
    ).toContain("Historical check only");
  });
});
