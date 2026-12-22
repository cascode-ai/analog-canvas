// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { createEmptyProject } from "@icm/model";
import { InMemorySymbolResolver } from "@icm/symbols";

import { ACCOUNT_CHANGED_EVENT, type SessionUser } from "../components/account";
import type { CloudProjectStore } from "../services/editor-services";
import { useGalleryPublishing } from "./use-gallery-publishing";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const account = (id: string): SessionUser => ({
  id,
  displayName: id,
  email: null,
  provider: "google",
  role: "user",
  isAdmin: false,
});

it("follows the account the page is told it now has (#3170)", async () => {
  let user: SessionUser | null = account("a");
  const saved = {
    id: "cloud",
    name: "OTA",
    updatedAt: "2026-12-01T00:00:00Z",
    revision: 1,
    schemaVersion: 1,
    galleryEntryId: null,
  };
  const projectStore: CloudProjectStore = {
    kind: "cloud",
    limit: 20,
    list: async () => ({ status: "listed", projects: [saved] }),
    save: vi.fn(),
    open: vi.fn(),
    delete: vi.fn(),
  };
  const identity = { getSessionUser: async () => user };
  const project = createEmptyProject("p", "P", "main");
  const resolver = new InMemorySymbolResolver([]);
  let shown!: ReturnType<typeof useGalleryPublishing>;
  function Harness() {
    shown = useGalleryPublishing({
      identity,
      projectStore,
      project,
      resolver,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Harness)));
  expect(shown.publishSession?.id).toBe("a");
  expect(shown.cloudProjects).toHaveLength(1);

  // A publish was refused: the session had ended in another tab.
  user = null;
  await act(async () => window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT)));
  expect(shown.publishSession).toBeNull();
  expect(shown.cloudProjects).toEqual([]);

  user = account("b");
  await act(async () => window.dispatchEvent(new Event(ACCOUNT_CHANGED_EVENT)));
  expect(shown.publishSession?.id).toBe("b");
  await act(async () => root.unmount());
});
