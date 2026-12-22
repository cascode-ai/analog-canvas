// @vitest-environment jsdom
import { Blob as NodeBlob } from "node:buffer";
import { createRoot } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { createEmptyProject, createSimulationFolder } from "@icm/model";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SimulationFiles } from "@icm/simulation-service/files";
import { createBrowserSimulationArchiveStore } from "./browser-simulation-archive-store";
import { BrowserSimulationSession } from "./browser-simulation-session";
import { captureSimulationRunArchive } from "./simulation-run-archive";
import type { Run } from "@icm/simulation-service/contract";
import {
  preferredResultTab,
  SpiceSimulationSurface,
} from "./spice-simulation-surface";
import type { SimulationAgentGuidanceProps } from "./simulation-agent-guidance";

function render(
  saved: boolean,
  broken = false,
  agentGuidance?: SimulationAgentGuidanceProps,
) {
  return renderToStaticMarkup(surface(saved, broken, agentGuidance));
}
function surface(
  saved: boolean,
  broken = false,
  agentGuidance?: SimulationAgentGuidanceProps,
) {
  const project = createEmptyProject("code", "Code");
  if (saved) {
    const folder = createSimulationFolder({
      id: "s",
      name: "RC",
      profileId: "local",
      documentId: project.topDocumentId,
    });
    if (broken)
      folder.input.files.find((f) => f.path === folder.input.configPath)!.text =
        "{";
    project.simulationFolders = [folder];
  }
  return (
    <SpiceSimulationSurface
      open
      agentGuidance={agentGuidance}
      maximized={false}
      project={project}
      activeDocumentId={project.topDocumentId}
      selectedFolderId={saved ? "s" : null}
      onSelectFolderId={() => {}}
      session={
        new BrowserSimulationSession({
          getProject: () => project,
          getProjectSessionId: () => "session",
        })
      }
      onToggleMaximized={() => {}}
      onMinimize={() => {}}
      onExit={() => {}}
      onSaveFolder={() => ({ status: "applied" })}
      onDeleteFolder={() => true}
      onHistoryBoundary={() => {}}
    />
  );
}
describe("source workspace default cutover", () => {
  it.each([false, true])(
    "keeps Agent guidance with saved folder=%s without side effects",
    (saved) => {
      let opened = false;
      const markup = render(saved, false, {
        status: "connected",
        onOpen: () => {
          opened = true;
        },
      });
      expect(markup).toContain("Agent connected");
      expect(markup).toContain("Tell your Agent your simulation goal");
      expect(opened).toBe(false);
      expect(markup.includes('aria-label="Agent simulation guide"')).toBe(
        !saved,
      );
      expect(markup.includes('class="simulation-agent-guidance"')).toBe(saved);
      expect(render(saved)).not.toContain("simulation-agent-guidance");
    },
  );
  it("retains the editor for invalid authored configuration rather than crashing or restoring a second form", () => {
    const markup = render(true, true);
    expect(markup).toContain("experiment.json");
    expect(markup).toContain('aria-label="Simulation Code workspace"');
    expect(markup).toContain("run.cir");
    expect(markup).not.toContain('aria-label="Measurements settings"');
  });
});

describe("the tab a run lands on", () => {
  it("shows a refused run's problem in Console, where its Sign in button is", () => {
    const run = (state: Run["state"], error?: Run["error"]) =>
      ({ id: "run", state, ...(error ? { error } : {}) }) as Run;
    expect(preferredResultTab(run("finished"))).toBe("specs");
    expect(
      preferredResultTab(
        run("finished", {
          code: "simulation-authentication-required",
          message: "Sign in to run simulations.",
          stage: "read",
          recovery: "reauthorize",
        }),
      ),
    ).toBe("console");
    expect(preferredResultTab(run("lost"))).toBe("console");
  });
});

describe("Run history", () => {
  it("lists every stored result after archiving one more", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    // jsdom's own Blob cannot be stored, as a browser's and Node's can.
    vi.stubGlobal("Blob", NodeBlob);
    const outputData = {
      schemaVersion: 1 as const,
      analyses: [],
      diagnostics: [],
    };
    const files = new SimulationFiles();
    const artifact = await files.put(
      "outputs.json",
      "application/json",
      JSON.stringify(outputData),
    );
    const store = createBrowserSimulationArchiveStore();
    for (let index = 0; index < 12; index += 1) {
      const captured = await captureSimulationRunArchive(files, {
        projectId: "code",
        presentation: {
          folderId: "s",
          folderName: "RC",
          analysisLabel: "OP",
          outputs: [],
        },
        prepared: {
          id: `prepared-${index}`,
          digest: "a".repeat(64),
          inputRevision: "rev",
          expiresAt: 1,
          mode: "source",
          environment: { profileId: "test" },
          vectors: [],
          outputs: [],
          deviceOperatingPoints: [],
          artifacts: [],
          warnings: [],
        },
        run: {
          id: `r${index}`,
          preparedId: `prepared-${index}`,
          inputRevision: "rev",
          state: "finished",
          artifacts: [artifact],
          outputData,
        },
      });
      if (!captured.ok) throw new Error(captured.error.message);
      const saved = await store.save({
        ...captured.value,
        id: `kept-${index}`,
        retention: "saved",
      });
      if (!saved.ok) throw new Error(saved.message);
    }
    // jsdom lays out no text, which the code editor measures.
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const rows = () =>
      host.querySelectorAll('[aria-label="Saved folder results"] li').length;
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find((item) =>
        item.textContent!.startsWith(label),
      )!;
    const archiveAction = () => {
      host
        .querySelector('[role="treeitem"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      return button("Archive current run");
    };
    try {
      root.render(surface(true));
      await vi.waitFor(() => expect(rows()).toBe(12));
      const results = () =>
        host.querySelector('[aria-label="Simulation results"]')!.textContent;
      expect(results()).toContain(
        "The last result is saved: open it from Run history in Explorer.",
      );
      button("Open result").click();
      await vi.waitFor(() =>
        expect(results()).toContain("Viewing a saved input snapshot"),
      );
      // Not compared with the current input, so not said to differ from it.
      expect(results()).not.toContain("input has changed");
      await vi.waitFor(() => expect(archiveAction().disabled).toBe(false));
      button("Archive current run").click();
      await vi.waitFor(async () =>
        expect(await store.list("code")).toMatchObject({
          value: { length: 13 },
        }),
      );
      await vi.waitFor(() => expect(rows()).toBe(13));
    } finally {
      root.unmount();
      host.remove();
      store.close();
      vi.unstubAllGlobals();
    }
  });
});
