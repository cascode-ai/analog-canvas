// @vitest-environment jsdom
import { IDBFactory } from "fake-indexeddb";
import { installEmptyTextLayout } from "../code-editor.test-support";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ComponentDefinitionEditor from "./component-definition-editor";
import { newComponentDefinition } from "./component-definition-edit";

installEmptyTextLayout();
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Publication journals before writing; without it no write would be sent.
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: {
      ready: Promise.resolve(),
      addEventListener() {},
      removeEventListener() {},
    },
  });
  HTMLDialogElement.prototype.showModal = function () {};
  HTMLDialogElement.prototype.close = function () {};
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(document, "fonts");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Component definition publication", () => {
  it("stops a save whose same-name lookup failed instead of creating a separate record", async () => {
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        if (url.pathname === "/api/auth/me")
          return Response.json({
            user: { id: "alice", displayName: "alice", isAdmin: false },
          });
        requests.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
        return Response.json({ error: "Lookup unavailable" }, { status: 503 });
      }),
    );
    const noop = () => null;
    await act(async () =>
      root.render(
        <ComponentDefinitionEditor
          authoringIdentity={{
            projectId: "project",
            projectSessionId: "session",
            draftId: "draft",
          }}
          authoringRevision="1"
          onAgentEdit={() => {}}
          definition={newComponentDefinition()}
          mode="library"
          onApplyDefinition={noop}
          onPlaceDefinition={noop}
          onSaveDefinitionDraft={noop}
          onSaveLibraryDraft={noop}
          onManaged={() => {}}
          onReloadLibrary={noop}
          onPlaceCircuit={() => {}}
          onClose={() => {}}
        />,
      ),
    );
    await act(async () => vi.advanceTimersByTimeAsync(400));
    const lookups = () =>
      requests.filter((request) => request.includes("view=same-name")).length;
    expect(lookups()).toBe(1);
    const save = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Save to my library",
    )!;
    expect(save.disabled).toBe(false);
    await act(async () => save.click());
    await act(async () => vi.advanceTimersByTimeAsync(400));
    expect(requests.filter((request) => !request.startsWith("GET"))).toEqual(
      [],
    );
    expect(container.textContent).toContain(
      "Could not check whether you already use this name: Lookup unavailable",
    );
    // The name is asked again before another save can go ahead.
    expect(lookups()).toBe(2);
  });
});
