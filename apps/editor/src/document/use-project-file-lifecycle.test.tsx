// @vitest-environment jsdom
import { File as NodeFile } from "node:buffer";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEmptyDocument,
  createEmptyProject,
  type CircuitProject,
} from "@icm/model";
import {
  CAN_WRITE_MOS_PLACEMENT_DEFAULTS,
  CURRENT_PROJECT_FILE_VERSION,
  serializeProject,
} from "@icm/project-protocol";
import { InMemorySymbolResolver } from "@icm/symbols";
import { createEditorFileCommands } from "../features/editor-shell/editor-file-commands";
import {
  createGalleryExampleCommands,
  type GalleryEntryContext,
} from "../features/editor-shell/gallery-example-commands";
import type { CloudProjectSaveOutcome } from "../features/editor-shell/cloud-projects";
import type { CloudProjectStore } from "../services/editor-services";
import {
  EditorDocumentController,
  useDocumentController,
} from "./document-controller";
import {
  useProjectFileLifecycle,
  type UseProjectFileLifecycleOptions,
} from "./use-project-file-lifecycle";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const view = { x: 0, y: 0, width: 1000, height: 800 };
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.restoreAllMocks();
  sessionStorage.clear();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function project(name = "A", parts = 3) {
  const result = createEmptyProject(name, name, "main");
  for (let i = 0; i < parts; i++)
    result.documents[0]!.instances.push({
      id: `r${i}`,
      reference: `R${i + 1}`,
      symbolId: "resistor",
      placement: {
        position: { x: i * 100, y: 0 },
        rotation: 0,
        mirror: "none",
      },
    });
  return result;
}

/** A chosen source file; jsdom's own File cannot be read. */
function sourceFile(text: string, name: string): File {
  return new NodeFile([text], name) as unknown as File;
}

function cloudStore(save: CloudProjectStore["save"]): CloudProjectStore {
  return {
    kind: "cloud",
    limit: 20,
    save,
    list: vi.fn(),
    open: vi.fn(),
    delete: vi.fn(),
  };
}

async function mount(
  store: CloudProjectStore | null = null,
  fetchImpl: typeof fetch = vi.fn(),
  initial = project(),
  openProjectInTab?: UseProjectFileLifecycleOptions["openProjectInTab"],
) {
  const recovery: UseProjectFileLifecycleOptions["recovery"] = {
    workingCopyId: "working-copy",
    ready: false,
    sessions: [],
    stage: vi.fn(),
    cancelPending: vi.fn(),
    flushNow: async () => "stored",
    beginWorkingCopy: vi.fn(),
    noteFormalFileHint: vi.fn(),
    discover: async () => {},
    readSessionProject: vi.fn(),
    deleteSession: async () => true,
  };
  let current!: {
    doc: ReturnType<typeof useDocumentController>;
    file: ReturnType<typeof useProjectFileLifecycle>;
    commands: ReturnType<typeof createGalleryExampleCommands>;
    fileCommands: ReturnType<typeof createEditorFileCommands>;
  };
  const statuses: string[] = [];
  let pendingEdits = false;
  let openBlocker: string | null = null;
  function Harness() {
    const doc = useDocumentController(initial, () => {});
    const file = useProjectFileLifecycle({
      projectStore: store,
      ...(openProjectInTab ? { openProjectInTab } : {}),
      project: doc.project,
      projectSessionId: doc.projectSessionId,
      viewBox: view,
      defaultViewBox: view,
      recovery,
      beforeSnapshot: async () => doc.controller.project,
      hasPendingEdits: () => pendingEdits,
      describeOpenBlocker: () => openBlocker,
      installProject: (next) => doc.replaceProject(next),
      setStatus: (message) => statuses.push(message),
      onCloudProjectSaved: () => {},
    });
    const commands = createGalleryExampleCommands({
      defaultViewBox: view,
      replaceActiveProject: file.replaceActiveProject,
      captureRefreshTarget: file.captureReplacementTarget,
      guardDirtyReplacement: file.guardDirtyReplacement,
      beginCopyPlacement: () => {},
      cancelAllTransientInteraction: () => {},
      setGalleryEntryContext: () => {},
      setStatus: (message) => statuses.push(message),
      fetchImpl,
    });
    const fileCommands = createEditorFileCommands({
      project: doc.project,
      document: doc.project.documents[0]!,
      resolver: new InMemorySymbolResolver([]),
      defaultViewBox: view,
      exportDelivery: { deliverFile: vi.fn(), copyText: vi.fn() },
      electricalWarningsPresent: () => false,
      guardDirtyReplacement: file.guardDirtyReplacement,
      replaceActiveProject: file.replaceActiveProject,
      showNetlist: () => {},
      setImportReport: () => {},
      chooseNetlistEntry: async () => null,
      setSelectionOpen: () => {},
      setStatus: (message) => statuses.push(message),
    });
    current = { doc, file, commands, fileCommands };
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => root!.render(createElement(Harness)));
  return {
    get current() {
      return current;
    },
    statuses,
    setPendingEdits(value: boolean) {
      pendingEdits = value;
    },
    setOpenBlocker(value: string) {
      openBlocker = value;
    },
    async rename(name: string) {
      await act(async () => {
        const next = structuredClone(current.doc.project);
        next.name = name;
        next.structureRevision++;
        current.doc.commitProjectStructure(next);
      });
    },
    async guard() {
      await act(async () =>
        current.file.guardDirtyReplacement("Open B", () => {
          current.file.replaceActiveProject(project("B"));
        }),
      );
      expect(current.file.replaceGuard?.intent).toBe("Open B");
    },
  };
}

const saved = {
  status: "saved",
  project: {
    id: "cloud-A",
    revision: 1,
    name: "A",
    galleryEntryId: null,
    schemaVersion: CURRENT_PROJECT_FILE_VERSION,
    updatedAt: "2026-11-04T00:00:00Z",
  },
} satisfies CloudProjectSaveOutcome;

it("opens a Cloud Project in the current tab while the local writer is one schema behind", async () => {
  const incoming = project("MOS Project", 0);
  incoming.documents.push(createEmptyDocument("sibling", "Sibling"));
  const document = incoming.documents[0]!;
  document.nets.push({ id: "net-ground", terminals: [] });
  document.mosBulkDefaults = { nmosNetId: "net-ground" };
  document.instances.push({
    id: "M1",
    reference: "M1",
    symbolId: "nmos",
    symbolVariantId: "textbook-3terminal",
    placement: null,
    netlist: { parameters: { w: "1u" } },
  });
  const file = JSON.parse(serializeProject(incoming));
  file.schemaVersion = 90;
  file.documents[0].instances[0].parameters = {};
  file.documents[0].instances[0].placementDefaults = { w: "1u" };
  const store = cloudStore(vi.fn());
  vi.mocked(store.open).mockResolvedValue({
    status: "opened",
    project: {
      id: "remote-mos",
      name: incoming.name,
      schemaVersion: 90,
      updatedAt: "2026-12-03T04:00:00Z",
      revision: 1,
      projectText: JSON.stringify(file),
    },
  });
  const editor = await mount(store, vi.fn(), project("Empty", 0));
  await act(async () => {
    expect(
      await editor.current.file.openCloudProjectById("remote-mos"),
    ).toMatchObject({ applied: true });
  });
  const installed = editor.current.doc.project.documents[0]!;
  expect(installed.instances[0]?.netlist?.placementDefaults).toEqual(["w"]);
  expect(installed.nets[0]).toMatchObject({
    id: "net-ground",
    terminals: [{ instanceId: "M1", pinName: "B" }],
  });
  let edited = false;
  await act(async () => {
    const result = editor.current.doc.controller.dispatchTransaction({
      transactionId: "write-sibling",
      documentId: "sibling",
      expectedRevision: 0,
      actor: { kind: "human", id: "test" },
      edits: [
        {
          kind: "add_instance",
          instance: {
            id: "R1",
            symbolId: "resistor",
            reference: "R1",
            placement: null,
          },
        },
      ],
    });
    edited = result.ok;
  });
  expect(edited).toBe(CAN_WRITE_MOS_PLACEMENT_DEFAULTS);
});

it("keeps edits made during Save and continue, and can save them on retry", async () => {
  const response = deferred<CloudProjectSaveOutcome>();
  const written: CircuitProject[] = [];
  const editor = await mount(
    cloudStore(async (snapshot) => {
      written.push(snapshot);
      return written.length === 1 ? response.promise : saved;
    }),
  );
  await editor.rename("Before save");
  await editor.guard();
  await act(async () => editor.current.file.saveAndContinueReplaceGuard());
  await editor.rename("Edited while saving");
  await act(async () => {
    response.resolve(saved);
  });
  expect(editor.current.doc.project.name).toBe("Edited while saving");
  expect(editor.current.file.hasUnsavedChanges()).toBe(true);
  expect(editor.current.file.replaceGuard).not.toBeNull();
  expect(editor.statuses.at(-1)).toContain("newer edits remain unsaved");
  expect(editor.current.file.replaceGuard?.problem).toEqual({
    kind: "failed",
    message: "Saved, but newer edits remain unsaved. Save again to continue.",
  });
  await act(async () => editor.current.file.saveAndContinueReplaceGuard());
  expect(written.at(-1)?.name).toBe("Edited while saving");
  expect(editor.current.doc.project.name).toBe("B");
  expect(editor.current.file.replaceGuard).toBeNull();
});

it("asks how to keep the work when Save finds no account (#2161)", async () => {
  const editor = await mount(
    cloudStore(async () => ({ status: "signed-out" })),
  );
  await editor.rename("Sketch");
  await act(async () => editor.current.file.saveByHand());
  expect(editor.current.file.saveSignInOpen).toBe(true);
  expect(editor.current.file.hasUnsavedChanges()).toBe(true);
  await act(async () => editor.current.file.closeSaveSignIn());
  expect(editor.current.file.saveSignInOpen).toBe(false);
  expect(editor.current.doc.project.name).toBe("Sketch");
});

describe("a Cloud Project saved elsewhere since it was opened (#3170)", () => {
  /** A Project opened at revision 1, edited here and saved elsewhere. */
  async function conflicted(open: CloudProjectStore["open"]) {
    const newer = { ...saved.project, revision: 2 };
    const written: (string | undefined)[] = [];
    const store = cloudStore(async (_, binding) => {
      written.push(binding?.id);
      return binding
        ? { status: "conflict", project: newer }
        : { status: "saved", project: { ...newer, id: "cloud-copy" } };
    });
    store.open = open;
    const tabs = vi.fn(async (next: CircuitProject) => {
      left = {
        binding: editor.current.file.cloudBinding,
        unsaved: editor.current.file.hasUnsavedChanges(),
        name: editor.current.doc.project.name,
        opened: next.name,
      };
      return true;
    });
    let left: Record<string, unknown> | undefined;
    const editor = await mount(store, undefined, project(), tabs);
    await act(async () =>
      editor.current.file.replaceActiveProject(project("A"), view, {
        cloudBinding: { id: "cloud-A", revision: 1 },
        persistenceState: "clean",
      }),
    );
    await editor.rename("Edited here");
    await act(async () => editor.current.file.saveByHand());
    expect(editor.current.file.saveConflictOpen).toBe(true);
    return { editor, tabs, written, left: () => left };
  }

  it("opens the newer version beside the drawing, which stays unsaved in its own tab", async () => {
    const { editor, left } = await conflicted(async () => ({
      status: "opened",
      project: {
        ...saved.project,
        revision: 2,
        projectText: serializeProject(project("Saved elsewhere")),
      },
    }));
    await act(async () => editor.current.file.openNewerCloudVersion());
    expect(editor.current.file.saveConflictOpen).toBe(false);
    expect(left()).toEqual({
      binding: null,
      unsaved: true,
      name: "Edited here",
      opened: "Saved elsewhere",
    });
  });

  it("keeps the drawing where it is when the newer version cannot be read", async () => {
    const { editor, tabs } = await conflicted(async () => ({
      status: "unreachable",
      message: "offline",
    }));
    await act(async () => editor.current.file.openNewerCloudVersion());
    expect(tabs).not.toHaveBeenCalled();
    expect(editor.current.file.cloudBinding).toEqual({
      id: "cloud-A",
      revision: 1,
    });
    expect(editor.current.file.hasUnsavedChanges()).toBe(true);
    expect(editor.statuses.at(-1)).toContain("offline");
  });

  it("saves a copy as another Cloud Project", async () => {
    const { editor, written } = await conflicted(vi.fn());
    await act(async () =>
      editor.current.file.saveProjectToCloud(undefined, true),
    );
    expect(written).toEqual(["cloud-A", undefined]);
    expect(editor.current.file.cloudBinding?.id).toBe("cloud-copy");
    expect(editor.current.file.hasUnsavedChanges()).toBe(false);
  });
});

it("tells the dialog why Save and continue stopped (#2155)", async () => {
  const outcomes: CloudProjectSaveOutcome[] = [
    { status: "signed-out" },
    { status: "unreachable", message: "offline" },
  ];
  const editor = await mount(cloudStore(async () => outcomes.shift()!));
  await editor.rename("Before save");
  await editor.guard();
  await act(async () => editor.current.file.saveAndContinueReplaceGuard());
  expect(editor.current.file.replaceGuard?.problem).toEqual({
    kind: "signed-out",
  });
  await act(async () => editor.current.file.saveAndContinueReplaceGuard());
  expect(editor.current.file.replaceGuard?.problem).toEqual({
    kind: "failed",
    message: "Cloud Projects unavailable; work remains local (offline)",
  });
  // Nothing was replaced meanwhile.
  expect(editor.current.doc.project.name).toBe("Before save");

  // Signed out, the Project file is the way on.
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:project");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await act(async () => editor.current.file.exportAndContinueReplaceGuard());
  expect(editor.current.file.replaceGuard).toBeNull();
  expect(editor.current.doc.project.name).toBe("B");
});

it("asks before New Project replaces an unsaved one-part sketch (#2147)", async () => {
  const editor = await mount(null, vi.fn(), project("A", 1));
  await editor.rename("Sketch");
  expect(editor.current.file.hasUnsavedChanges()).toBe(true);
  // Too small for the browser leave prompt, yet replacing it would take the
  // tab's Undo with it.
  expect(editor.current.file.hasUnsafeWork()).toBe(false);
  await act(async () => editor.current.file.createNewProject());
  expect(editor.current.file.replaceGuard?.intent).toBe("Create a new Project");
  expect(editor.current.doc.project.name).toBe("Sketch");
  await act(async () => editor.current.file.cancelReplaceGuard());
  expect(editor.current.file.replaceGuard).toBeNull();
  expect(editor.current.doc.project.documents[0]!.instances).toHaveLength(1);
  await act(async () => {
    editor.current.doc.transact([{ kind: "undo" }]);
  });
  expect(editor.current.doc.project.name).toBe("A");

  // Leaving the editor keeps the window's tabs: no question for a sketch.
  await editor.rename("Sketch");
  const leave = vi.fn();
  await act(async () =>
    editor.current.file.guardDirtyReplacement("Go to Gallery", leave, {
      leavesEditor: true,
    }),
  );
  expect(leave).toHaveBeenCalledWith(false);
  expect(editor.current.file.replaceGuard).toBeNull();
});

it("asks before a SPICE import replaces an unsaved sketch (#2152)", async () => {
  const editor = await mount(
    null,
    vi.fn(),
    createEmptyProject("A", "A", "main"),
  );
  await editor.rename("Testbench edited");
  const rc = sourceFile(
    "* RC\nV1 vin 0 DC 1\nR1 vin vout 1k\nC1 vout 0 1n\n.end\n",
    "qa-rc.cir",
  );
  // A file that does not import leaves the Project as it was, unasked.
  await act(async () =>
    editor.current.fileCommands.importSpiceFiles([
      sourceFile("* none\n", "notes.txt"),
    ]),
  );
  expect(editor.current.file.replaceGuard).toBeNull();
  expect(editor.current.doc.project.name).toBe("Testbench edited");

  await act(async () => editor.current.fileCommands.importSpiceFiles([rc]));
  expect(editor.current.file.replaceGuard?.intent).toBe("Import SPICE sources");
  expect(editor.current.doc.project.name).toBe("Testbench edited");
  // Stay keeps the tab, and its Undo.
  await act(async () => editor.current.file.cancelReplaceGuard());
  expect(editor.current.doc.project.name).toBe("Testbench edited");
  await act(async () => {
    editor.current.doc.transact([{ kind: "undo" }]);
  });
  expect(editor.current.doc.project.name).toBe("A");

  await editor.rename("Testbench edited");
  await act(async () => editor.current.fileCommands.importSpiceFiles([rc]));
  await act(async () => editor.current.file.confirmReplaceGuard());
  expect(
    editor.current.doc.project.documents.flatMap(({ instances }) =>
      instances.map(({ reference }) => reference),
    ),
  ).toEqual(expect.arrayContaining(["V1", "R1", "C1"]));
});

it.each(["switch", "edit", "replace", "unapplied code draft"])(
  "ignores Gallery refresh after %s",
  async (action) => {
    const response = deferred<Response>();
    const editor = await mount(null, () => response.promise);
    const oldController = editor.current.doc.controller;
    const context: GalleryEntryContext = {
      id: "gallery-A",
      projectId: "A",
      name: "A",
      ownerUserId: null,
      author: "",
      description: "",
      tags: [],
    };
    let refreshing!: Promise<void>;
    await act(async () => {
      refreshing = editor.current.commands.refreshGalleryEntry(context);
    });
    if (action === "switch") {
      await act(async () => {
        editor.current.doc.activateSession(
          new EditorDocumentController(project("B")),
        );
        editor.current.file.restoreFileSession({
          persistenceState: "dirty",
          cloudBinding: { id: "cloud-B", revision: 7 },
          savedBaseline: null,
          safeSnapshotToken: null,
        });
      });
    } else if (action === "edit") {
      await editor.rename("Edited A");
    } else if (action === "unapplied code draft") {
      editor.setOpenBlocker("a code panel holds a draft that is not applied");
    } else {
      await act(async () => {
        editor.current.file.replaceActiveProject(project("B"));
      });
    }
    const before = editor.current.doc.project;
    const fileBefore = editor.current.file.captureFileSession();
    const oldBefore = oldController.project;
    await act(async () => {
      response.resolve(
        new Response(
          JSON.stringify({
            projectText: serializeProject(project("Updated A")),
          }),
        ),
      );
      await refreshing;
    });
    expect(editor.current.doc.project).toEqual(before);
    expect(oldController.project).toEqual(oldBefore);
    expect(editor.current.file.captureFileSession()).toEqual(fileBefore);
    expect(editor.current.file.replaceGuard).toBeNull();
  },
);

it("is clean after Undo to saved content and dirty again after Redo", async () => {
  const editor = await mount(cloudStore(async () => saved));
  await act(async () => {
    await editor.current.file.saveProjectToCloud();
  });
  expect(editor.current.file.hasUnsavedChanges()).toBe(false);
  await editor.rename("Edited");
  expect(editor.current.file.hasUnsavedChanges()).toBe(true);
  await act(async () => {
    editor.current.doc.transact([{ kind: "undo" }]);
  });
  expect(editor.current.doc.project.name).toBe("A");
  expect(editor.current.file.persistenceState).toBe("clean");
  expect(editor.current.file.hasUnsavedChanges()).toBe(false);
  await act(async () => {
    editor.current.doc.transact([{ kind: "redo" }]);
  });
  expect(editor.current.doc.project.name).toBe("Edited");
  expect(editor.current.file.hasUnsavedChanges()).toBe(true);
});

it.each(["draft", "switch"])(
  "does not continue a Cloud save after a new %s",
  async (change) => {
    const response = deferred<CloudProjectSaveOutcome>();
    const editor = await mount(cloudStore(() => response.promise));
    await editor.rename("Unsaved A");
    await editor.guard();
    await act(async () => editor.current.file.saveAndContinueReplaceGuard());
    if (change === "draft") editor.setPendingEdits(true);
    else
      await act(async () => {
        editor.current.doc.activateSession(
          new EditorDocumentController(project("C")),
        );
        editor.current.file.restoreFileSession({
          persistenceState: "dirty",
          cloudBinding: { id: "cloud-C", revision: 4 },
          savedBaseline: null,
          safeSnapshotToken: null,
        });
      });
    await act(async () => {
      response.resolve(saved);
    });
    expect(editor.current.doc.project.name).toBe(
      change === "draft" ? "Unsaved A" : "C",
    );
    expect(editor.current.file.hasUnsavedChanges()).toBe(true);
    if (change === "switch")
      expect(editor.current.file.cloudBinding?.id).toBe("cloud-C");
  },
);

it("refreshes an untouched Gallery project normally", async () => {
  const editor = await mount(
    null,
    async () =>
      new Response(
        JSON.stringify({
          projectText: serializeProject(project("Updated A")),
        }),
      ),
  );
  await act(async () =>
    editor.current.commands.refreshGalleryEntry({
      id: "gallery-A",
      projectId: "A",
      name: "A",
      ownerUserId: null,
      author: "",
      description: "",
      tags: [],
    }),
  );
  expect(editor.current.doc.project.name).toBe("Updated A");
  expect(editor.current.file.hasUnsavedChanges()).toBe(false);
});
