import { AGENT_API_VERSION } from "@icm/agent-adapter";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createSimulationFolder,
  readSimulationExperimentConfig,
  type CircuitProject,
} from "@icm/model";
import {
  CAN_WRITE_AUTHORED_PIN_ORDER,
  parseProject,
  serializeProject,
} from "@icm/project-protocol";
import { importSpiceSources } from "@icm/spice";
import type { Capabilities } from "@icm/simulation-service/contract";
import { callTool, type ToolSessionState } from "../../../mcp-server/src/tools";
import { compareExpectedNetlist } from "../../../mcp-server/src/netlist-comparison";
import { createDefaultNetlistExportPreferences } from "../features/netlist-export/netlist-export-preferences";
import {
  placementModelTarget,
  placementProcessFill,
} from "../features/netlist-export/netlist-process";
import { createAgentGalleryPublisher } from "./agent-gallery-publish";
import {
  ALL_AGENT_SCOPES,
  emptyAgentProject,
  liveAgentEditor,
  personEdits,
  type LiveAgentEditorOptions,
} from "./live-agent-editor.test-support";
import { validGalleryFields } from "../gallery-search";
import { AgentGallerySearch } from "@icm/agent-adapter";
import otaLibrary from "../../../../fixtures/netlists/native-ota-library/legacy-source.icproj.json";
import { dividerProjectText } from "../../../../worker/gallery-simulation-checks.test-support";
import { AI_SEATS } from "../../../../worker/auth";
import {
  adminOf,
  editorFetchAs,
  environment,
  rejectOne,
  seatOf,
  submitOne,
} from "../../../../worker/gallery.test-support";
import { createExternalSubcircuitInstance } from "@icm/edit-engine";
import {
  AGENT_MCP_VERSION,
  agentMcpBootstrapManifest,
} from "@icm/agent-adapter";

// Measuring a figure's crop needs a real browser layout; everything around
// it, the same formal SVG included, runs as it does in the Editor.
vi.mock("@icm/exporters", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@icm/exporters")>();
  return {
    ...actual,
    createBrowserFormalExportSource: async (
      ...args: Parameters<typeof actual.createFormalExportSource>
    ) => actual.createFormalExportSource(...args),
  };
});

type LiveEditor = ReturnType<typeof liveAgentEditor>;

const dutDocumentId = "document-ota-5t";
const dutName = "ota_5t";
// The OTA Cell's exported order: the testbench connects by position.
const dutPorts = ["VDD", "VSS", "IBIAS", "VINN", "VINP", "VOUT"];

function parseText(result: { content: { type: string; text?: string }[] }) {
  expect(result.content[0]?.type).toBe("text");
  return JSON.parse(result.content[0]!.text!);
}

/** The OTA library Project, as the editor opens the file. */
function otaProject(): CircuitProject {
  return parseProject(JSON.stringify(otaLibrary));
}

/** The MCP server's tools, on a session with the live editor. */
function mcp(options: LiveAgentEditorOptions = {}) {
  const editor = liveAgentEditor(options);
  const session: ToolSessionState = { client: editor.client };
  const call = (name: string, args: unknown) => callTool(name, args, session);
  const tool = async (name: string, args: unknown) =>
    parseText(await call(name, args));
  return { ...editor, session, call, tool };
}

async function connected(options: LiveAgentEditorOptions = {}) {
  const editor = mcp(options);
  expect(
    await editor.tool("connect", { claimCode: "session-1.code" }),
  ).toMatchObject({ ok: true });
  return editor;
}

it("MCP applies a native external owner through the GUI contract and derives both copy dialects", async () => {
  const { tool, controller } = await connected();
  const result = await tool("advanced_transact", {
    structureEdits: [
      {
        kind: "apply_model_source",
        source: {
          id: "native",
          revision: 0,
          language: "spice",
          entry: "rc.spice",
          dependencies: [],
          files: [
            { path: "rc.spice", text: ".subckt rc\nR1 local 0 1k\n.ends rc\n" },
          ],
        },
        definitions: [{ definitionId: "rc", entry: "rc" }],
        transform: { language: "spectre" },
      },
    ],
  });
  expect(result).toMatchObject({ ok: true });
  expect(controller.project.modelSources![0]!.language).toBe("spectre");
  const instance = createExternalSubcircuitInstance(
    "X1",
    controller.project.externalSubcircuitDefinitions[0]!,
    { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
  );
  expect(
    await tool("advanced_transact", {
      edits: [{ kind: "add_instance", instance }],
    }),
  ).toMatchObject({ ok: true });
  const source = structuredClone(controller.project.modelSources);
  for (const format of ["spice", "spectre"]) {
    const copied = await tool("netlist_code", { action: "read", format });
    expect(copied).toMatchObject({
      ok: true,
      netlist: {
        status: "ready",
        text: expect.stringContaining(
          format === "spice" ? ".subckt rc" : "subckt rc ()",
        ),
      },
    });
  }
  expect(controller.project.modelSources).toEqual(source);
  await tool("apply_actions", { actions: [{ kind: "undo" }] });
  await tool("apply_actions", { actions: [{ kind: "undo" }] });
  expect(controller.project.modelSources ?? []).toEqual([]);
});

/** Each Snapshot request the editor answered, by projection. */
function snapshotReads(http: LiveEditor["http"]) {
  return http.circuitCalls.flatMap(({ request }) =>
    request.operation === "snapshot" ? [request.projection ?? "full"] : [],
  );
}

function transacts(http: LiveEditor["http"]) {
  return http.circuitCalls.filter(
    ({ request }) => request.operation === "transact",
  ).length;
}

const place = (
  symbol: string,
  reference: string,
  x: number,
  extra: Record<string, unknown> = {},
) => ({
  kind: "place-component",
  symbol,
  reference,
  position: { x, y: 100 },
  ...extra,
});
const pin = (instance: string, name: string) => ({
  kind: "pin",
  instance,
  pin: name,
});

/** A Cell Pin's own pin, found by its terminal's name. */
function cellPin(editor: LiveEditor, name: string) {
  const terminal = editor.controller.document.netlist!.terminals.find(
    (item) => item.name === name,
  )!;
  return {
    kind: "pin",
    instance: { kind: "instance", id: terminal.interfaceInstanceIds[0]! },
    pin: "P",
  };
}

async function apply(editor: LiveEditor, actions: unknown[]) {
  const report = await editor.client.applyActions(actions);
  expect(report.ok, report.message).toBe(true);
  return report;
}

/**
 * The simulation service the editor's Simulation resource calls over the
 * network. Only its answer is scripted: it offers these Profiles.
 */
function profileService(
  ...profiles: {
    id: string;
    engine: "ngspice";
    devices?: string[];
  }[]
): typeof fetch {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { operation?: string };
    if (body.operation !== "capabilities")
      return Response.json({ error: "unexpected" }, { status: 500 });
    return Response.json({
      configured: true,
      inputs: ["source"],
      analyses: ["op"],
      parsedAnalyses: ["op"],
      profiles: profiles.map((profile) => ({ ...profile, corners: [] })),
      maxTimeoutMs: 1000,
      maxInputBytes: 10000,
      maxOutputBytes: 10000,
      cancel: false,
    } satisfies Capabilities);
  }) as typeof fetch;
}

/** The Gallery service's answers over the network, for these entries. */
function galleryService(entries: Record<string, CircuitProject>) {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/gallery" || url.startsWith("/api/gallery?"))
      return Response.json({
        entries: Object.entries(entries).map(([id, project]) => ({
          id,
          name: project.name,
          author: "Magic Li",
          description: "",
          createdAt: "2026-09-20T00:00:00.000Z",
          schemaVersion: project.schemaVersion,
          tags: [],
        })),
        nextCursor: null,
        total: Object.keys(entries).length,
      });
    const id = decodeURIComponent(url.slice("/api/gallery/".length));
    const project = entries[id];
    return project
      ? Response.json({
          entry: { id, name: project.name },
          projectText: serializeProject(project),
        })
      : new Response(null, { status: 404 });
  }) as typeof fetch;
}

describe("MCP tools on the live editor", () => {
  it("searches the public Gallery through the Agent before paging and reads the chosen revision", async () => {
    const env = environment();
    const cookie = await adminOf(env);
    expect(
      validGalleryFields(
        AgentGallerySearch.shape.fields.unwrap().element.options,
      ),
    ).toBe(true);
    const ids = [];
    for (const name of ["First OTA", "Second OTA"]) {
      ids.push(
        await submitOne(env, name, {
          cookie,
          text: dividerProjectText(name, "vmid > 0.4"),
          publicSimulation: true,
        }),
      );
    }
    await submitOne(env, "Third OTA", { cookie });
    const editor = await connected({
      projectHost: { fetch: editorFetchAs(env, cookie) },
    });
    const args = {
      action: "list",
      query: "OTA dc vmid",
      parts: ["0-10"],
      ai: "human",
      subcomponents: "hide",
      withoutReference: true,
      fields: ["name", "analyses", "measurements"],
      tier: "all",
      order: "oldest",
      limit: 1,
    };
    const web = await (
      await editorFetchAs(
        env,
        cookie,
      )(
        "/api/gallery?q=OTA+dc+vmid&fields=name,analyses,measurements&tier=all&order=oldest&parts=0-10&ai=0&subcomponents=0&reference=0&limit=1",
      )
    ).json();
    const first = await editor.tool("gallery_circuits", args);
    expect(first.total).toBe(web.total);
    expect(first.nextCursor).toBe(web.nextCursor);
    expect(
      (await editor.tool("gallery_circuits", { ...args, ai: "ai" })).total,
    ).toBe(0);
    expect(first).toMatchObject({
      total: 2,
      entries: [
        {
          id: ids[0],
          analyses: ["dc"],
          measurements: ["vmid"],
          process: ["sky130"],
          devices: ["resistor", "voltage-source"],
        },
      ],
    });
    const second = await editor.tool("gallery_circuits", {
      ...args,
      cursor: first.nextCursor,
    });
    expect(second).toMatchObject({
      total: null,
      nextCursor: null,
      entries: [{ id: ids[1] }],
    });
    const read = await editor.tool("gallery_circuits", {
      action: "read",
      galleryEntryId: ids[0],
      publicCard: true,
      netlistFormat: null,
    });
    expect(first.entries[0].revisionId).toEqual(read.entry.revisionId);
    expect(read.measurement.folderId).toBe("divider-dc");
    expect(
      await editor.tool("gallery_circuits", { ...args, fields: ["devices"] }),
    ).toMatchObject({ total: 0, entries: [] });
    expect(
      (await editor.call("gallery_circuits", { ...args, fields: ["bogus"] }))
        .isError,
    ).toBe(true);
  });

  it("reads only the cited Gallery revision and rechecks withdrawal on retry", async () => {
    const env = environment();
    const cookie = await adminOf(env);
    const galleryEntryId = await submitOne(env, "Cited OTA", { cookie });
    const gallery = editorFetchAs(env, cookie);
    let stale: unknown;
    const editor = await connected({
      projectHost: {
        fetch: async (input, init) =>
          stale ? Response.json(stale) : gallery(input, init),
      },
    });
    const read = await editor.tool("gallery_circuits", {
      action: "read",
      galleryEntryId,
      netlistFormat: null,
    });
    const revisionId = read.entry.revisionId;
    const path = "/api/gallery/" + galleryEntryId;
    const current = await (
      await gallery(path + "/revisions/" + revisionId)
    ).json();
    const target = { galleryEntryId, revisionId };
    const cited = await editor.tool("gallery_circuits", {
      action: "cite",
      ...target,
    });
    expect(cited).toMatchObject({ ok: true, ...current, status: "current" });
    expect(cited.rights).toStrictEqual(current.rights);
    const request = {
      apiVersion: AGENT_API_VERSION,
      requestId: "cite-twice",
      operation: "read-gallery-revision",
      ...target,
    } as const;
    expect(await editor.client.projectResource(request)).toMatchObject({
      ok: true,
      ...current,
    });
    expect((await gallery(path + "/recycle", { method: "POST" })).ok).toBe(
      true,
    );
    expect(await editor.client.projectResource(request)).toEqual({
      ok: true,
      apiVersion: AGENT_API_VERSION,
      requestId: "cite-twice",
      operation: "read-gallery-revision",
      entryId: galleryEntryId,
      revisionId,
      status: "restricted",
    });
    for (const inconsistent of [
      { ...current, status: "pruned" },
      { ...current, revisionId: "new-revision" },
      { ...current, rights: { ...current.rights, revision: "different" } },
    ]) {
      stale = inconsistent;
      const reply = await editor.client.projectResource(request);
      expect(reply).toMatchObject({
        ok: false,
        error: { code: "GALLERY_ENTRY_INVALID" },
      });
      expect(reply).not.toHaveProperty("projectText");
    }
  });

  it("reads the public measurement and its saved folder through MCP and the client", async () => {
    const env = environment();
    const galleryEntryId = await submitOne(env, "Divider", {
      publicSimulation: true,
      text: dividerProjectText("Divider", "vmid range 0.45 0.55 unit=V"),
    });
    const opened: CircuitProject[] = [];
    const editor = await connected({
      projectHost: { fetch: editorFetchAs(env, "") },
      openProjectInNewTab: async (project) => {
        opened.push(project);
        return true;
      },
    });
    const result = await editor.tool("gallery_circuits", {
      action: "read",
      galleryEntryId,
      publicCard: true,
      netlistFormat: null,
    });
    const expected = {
      ok: true,
      measurement: {
        source: "Design target",
        folderId: "divider-dc",
        readings: [{ name: "vmid", method: "meas dc vmid find v(mid) at=1" }],
      },
    };
    expect(result).toMatchObject(expected);
    const read = await editor.client.projectResource({
      apiVersion: AGENT_API_VERSION,
      requestId: "public-card",
      operation: "read-gallery-entry",
      galleryEntryId,
      publicCard: true,
      netlistFormat: null,
    });
    expect(read).toMatchObject(expected);
    if (!read.ok || read.operation !== "read-gallery-entry")
      throw Error("Read failed");
    const test = {
      revisionId: read.entry.revisionId,
      folderId: read.measurement?.folderId,
      binding: read.measurement?.binding,
    };
    expect(
      await editor.tool("gallery_circuits", {
        action: "open",
        galleryEntryId,
        test: { ...test, binding: "0".repeat(64) },
      }),
    ).not.toMatchObject({ ok: true });
    expect(opened).toHaveLength(0);
    expect(
      await editor.tool("gallery_circuits", {
        action: "open",
        galleryEntryId,
        test,
      }),
    ).toMatchObject({ ok: true, testbenches: [{ id: "divider-dc" }] });
    expect(opened[0]!.id).not.toBe(parseProject(read.projectCode).id);
    const copy = await connected({ project: opened[0]! });
    expect(
      await copy.tool("simulation_folder", { action: "list" }),
    ).toMatchObject({ folders: [{ id: "divider-dc", name: "Divider DC" }] });
  });
  it("downloads and verifies a public ZIP through the Gallery MCP read", async () => {
    const env = environment();
    const id = await submitOne(env, "Divider", {
      text: dividerProjectText("Divider", "vmid range 0.45 0.55 unit=V"),
      publicSimulation: true,
    });
    const gallery = editorFetchAs(env, "");
    const editor = await connected({ projectHost: { fetch: gallery } });
    const result = (await editor.tool("gallery_circuits", {
      action: "read",
      galleryEntryId: id,
      netlistFormat: null,
    })) as {
      entry: { revisionId: string };
      downloads: { project: string; zip: string };
    };
    const { unzipSync, strFromU8 } = await import("fflate");
    const response = await gallery(result.downloads.zip);
    if (!response.ok) throw Error(await response.text());
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
    const manifest = JSON.parse(strFromU8(files["manifest.json"]!));
    expect(manifest.revisionId).toBe(result.entry.revisionId);
    expect(strFromU8(files["project.icproj.json"]!)).toBe(
      await (await gallery(result.downloads.project)).text(),
    );
    for (const [path, digest] of Object.entries(manifest.sha256)) {
      expect(createHash("sha256").update(files[path]!).digest("hex")).toBe(
        digest,
      );
    }
  });

  it("inserts a Gallery drawing into the target Cell without opening or replacing a Project", async () => {
    const source = await connected();
    await apply(source, [
      place("port", "I", 50),
      place("resistor", "R1", 100, { parameters: { value: "1k" } }),
      place("port", "O", 250),
    ]);
    await apply(source, [
      { kind: "connect", from: cellPin(source, "I"), to: pin("R1", "1") },
      { kind: "connect", from: pin("R1", "2"), to: cellPin(source, "O") },
    ]);
    const sourceCode = serializeProject(source.controller.project);
    const sent: unknown[] = [];
    const editor: Awaited<ReturnType<typeof connected>> = await connected({
      projectHost: {
        publishToGallery: createAgentGalleryPublisher({
          confirmEffect: () => true,
          current: () => ({
            project: editor.controller.project,
            linked: null,
            cloudBinding: null,
          }),
          published: () => {},
          fetch: async (input, init) => {
            if (input === "/api/auth/me")
              return Response.json({ user: { id: "publisher" } });
            if (String(input).endsWith("/intent"))
              return Response.json({ key: crypto.randomUUID() });
            sent.push(JSON.parse(String(init?.body)));
            return Response.json({ id: "result" }, { status: 201 });
          },
        }),
        fetch: async (input) => {
          if (String(input).endsWith("/copy"))
            return Response.json({
              receipt: "cell-copy",
              projectText: sourceCode,
            });
          return Response.json({
            entry: {
              id: "g1",
              name: "Source",
              revisionId: "rev",
              sources: [{ kind: "cell", unavailable: true }],
              derivatives: [],
            },
            projectText: sourceCode,
          });
        },
      },
    });
    expect(
      await editor.tool("gallery_circuits", {
        action: "read",
        galleryEntryId: "g1",
        netlistFormat: null,
      }),
    ).toMatchObject({
      ok: true,
      entry: {
        revisionId: "rev",
        sources: [{ kind: "cell", unavailable: true }],
        derivatives: [],
      },
      downloads: {
        zip: "/api/gallery/g1?artifact=zip&revisionId=rev",
        project: "/api/gallery/g1?artifact=project&revisionId=rev",
      },
    });
    const legacy = await editor.client.projectResource({
      apiVersion: AGENT_API_VERSION,
      requestId: "read-legacy",
      operation: "read-gallery-entry",
      galleryEntryId: "g1",
      netlistFormat: null,
    });
    expect(legacy).toMatchObject({ ok: true });
    expect(legacy).not.toHaveProperty("entry.revisionId");
    const receipt = await editor.tool("gallery_circuits", {
      action: "insert",
      galleryEntryId: "g1",
      targetDocumentId: "main",
      position: { x: 300, y: 200 },
    });
    expect(receipt, JSON.stringify(receipt)).toMatchObject({
      ok: true,
      operation: "insert-gallery-entry",
      galleryEntryId: "g1",
      sourceDocumentId: "main",
      targetDocumentId: "main",
      instanceIds: [expect.any(String), expect.any(String), expect.any(String)],
    });
    const read = await editor.client.refreshSnapshot();
    expect(read.snapshot.project.id).toBe("project-1");
    expect(
      await editor.tool("gallery_circuits", {
        action: "publish",
        name: "Derivative",
        tags: [],
      }),
    ).toMatchObject({ ok: true });
    expect(sent).toMatchObject([{ sourceReceipts: ["cell-copy"] }]);
    expect(read.snapshot.document.instances).toHaveLength(3);
    expect(editor.controller.document.routes).toHaveLength(2);
    expect(editor.controller.document.annotations.length).toBeGreaterThan(0);
    expect(
      editor.controller.document.instances[0]!.placement?.position,
    ).toEqual({ x: 300, y: 200 });
    expect(serializeProject(source.controller.project)).toBe(sourceCode);
    for (const format of ["spice", "spectre"]) {
      expect(
        await editor.tool("netlist_code", { action: "read", format }),
      ).toMatchObject({
        ok: true,
        netlist: { status: "ready", text: expect.stringContaining("R1") },
      });
    }
    await apply(editor, [{ kind: "undo" }]);
    expect(editor.controller.document.instances).toHaveLength(0);
  });
  it("publishes the working copy to the Gallery through gallery_circuits, marked AI (#1415)", async () => {
    const sent: unknown[] = [];
    const editor: Awaited<ReturnType<typeof connected>> = await connected({
      projectHost: {
        publishToGallery: createAgentGalleryPublisher({
          confirmEffect: () => true,
          current: () => ({
            project: editor.controller.project,
            linked: null,
            cloudBinding: null,
          }),
          published: () => {},
          fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
            if (input === "/api/auth/me")
              return Response.json({ user: { id: "publisher" } });
            if (input === "/api/gallery/submissions/intent")
              return Response.json({
                key: "cn_11111111-1111-4111-8111-111111111111",
              });
            expect(input).toBe("/api/gallery/submissions/commit");
            sent.push(JSON.parse(String(init?.body)));
            return Response.json(
              { id: "g9", previewRevision: "r9" },
              { status: 201 },
            );
          }) as typeof fetch,
        }),
      },
    });
    expect(
      await editor.tool("gallery_circuits", {
        action: "publish",
        name: "Amp",
        tags: ["amplifier"],
      }),
    ).toMatchObject({ ok: true, galleryEntryId: "g9", url: "/g/g9" });
    expect(sent).toEqual([
      expect.objectContaining({
        name: "Amp",
        tags: ["amplifier"],
        aiGenerated: true,
      }),
    ]);
  });

  it("finds another AI account's rejected circuit, reads it and takes it over through gallery_circuits, still rejected (#1540)", async () => {
    const env = environment();
    const [claude, , sol] = AI_SEATS;
    const solCookie = await seatOf(env, 2);
    const claudeCookie = await seatOf(env, 0);
    const id = await submitOne(env, "Wien bridge", { cookie: solCookie });
    await rejectOne(env, id, "Loose wires.");
    const gallery = editorFetchAs(env, claudeCookie);
    const editor: Awaited<ReturnType<typeof connected>> = await connected({
      projectHost: {
        fetch: gallery,
        publishToGallery: createAgentGalleryPublisher({
          current: () => ({
            project: editor.controller.project,
            linked: null,
            cloudBinding: null,
          }),
          published: () => {},
          confirmEffect: () => true,
          fetch: async (input, init) =>
            input === "/api/auth/me"
              ? Response.json({ user: { id: claude!.userId } })
              : gallery(input, init),
        }),
      },
    });
    expect(
      await editor.tool("gallery_circuits", {
        action: "list",
        scope: "ai-seats",
        status: "rejected",
      }),
    ).toMatchObject({
      ok: true,
      entries: [
        {
          id,
          author: sol!.displayName,
          status: "rejected",
          rejectReason: "Loose wires.",
        },
      ],
    });
    expect(
      await editor.tool("gallery_circuits", {
        action: "read",
        galleryEntryId: id,
        netlistFormat: null,
      }),
    ).toMatchObject({ ok: true, entry: { id, name: "Wien bridge" } });
    expect(
      await editor.tool("gallery_circuits", {
        action: "update",
        galleryEntryId: id,
        takeOver: true,
      }),
    ).toMatchObject({ ok: true, galleryEntryId: id });
    expect(
      env.gallerySql
        .exec(
          "SELECT owner_user_id, status, reject_reason FROM gallery_entries WHERE id = ?",
          id,
        )
        .toArray(),
    ).toEqual([
      {
        owner_user_id: claude!.userId,
        status: "rejected",
        reject_reason: "Loose wires.",
      },
    ]);
  });

  it.each([
    ["missing", "GALLERY_ENTRY_NOT_FOUND"],
    ["empty", "COPY_EMPTY"],
  ])(
    "rejects %s Gallery insertion without opening or editing a Project",
    async (galleryEntryId, code) => {
      const editor = await connected({
        projectHost: { fetch: galleryService({ empty: emptyAgentProject() }) },
      });
      const before = serializeProject(editor.controller.project);
      expect(
        await editor.tool("gallery_circuits", {
          action: "insert",
          galleryEntryId,
          targetDocumentId: "main",
          position: { x: 100, y: 100 },
        }),
      ).toMatchObject({ ok: false, error: { code } });
      expect(serializeProject(editor.controller.project)).toBe(before);
    },
  );
  it.each(["revision", "structure", "session", "closed"])(
    "rechecks target %s after the Gallery download",
    async (change) => {
      const source = await connected();
      await apply(source, [place("resistor", "R1", 100)]);
      let finish!: (response: Response) => void;
      let available = true;
      let started!: () => void;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const editor = await connected({
        projectHost: {
          isProjectAvailable: () => available,
          fetch: async () => {
            started();
            return new Promise<Response>((resolve) => {
              finish = resolve;
            });
          },
        },
      });
      const pending = editor.tool("gallery_circuits", {
        action: "insert",
        galleryEntryId: "g1",
        targetDocumentId: "main",
        position: { x: 300, y: 200 },
      });
      await reading;
      if (change === "session")
        editor.controller.replaceProject(emptyAgentProject("Replacement"));
      else if (change === "closed") available = false;
      else if (change === "structure") {
        const read = await editor.tool("project_code", { action: "read" });
        const renamed = structuredClone(editor.controller.project);
        renamed.name = "Changed while downloading";
        expect(
          await editor.tool("project_code", {
            action: "replace",
            projectCode: serializeProject(renamed),
            expectedStructureRevision: read.structureRevision,
            expectedProjectDigest: read.expectedProjectDigest,
          }),
        ).toMatchObject({ ok: true });
      } else await apply(editor, [place("resistor", "R2", 100)]);
      const expected = serializeProject(editor.controller.project);
      finish(
        Response.json({
          projectText: serializeProject(source.controller.project),
        }),
      );
      expect(await pending).toMatchObject({
        ok: false,
        error: {
          code:
            change === "session" || change === "closed"
              ? "PROJECT_REPLACED"
              : "PROJECT_CONTEXT_STALE",
        },
      });
      expect(serializeProject(editor.controller.project)).toBe(expected);
    },
  );
  it("reports an uncertain commit as refresh, not permission to repeat the insert", async () => {
    const source = await connected();
    await apply(source, [place("resistor", "R1", 100)]);
    let editor!: Awaited<ReturnType<typeof connected>>;
    editor = await connected({
      projectHost: {
        fetch: galleryService({ g1: source.controller.project }),
        commitProjectStructure: (project, documentId) => {
          editor.controller.commitProjectStructure(project, documentId);
          throw new Error("commit notification failed");
        },
      },
    });
    expect(
      await editor.tool("gallery_circuits", {
        action: "insert",
        galleryEntryId: "g1",
        targetDocumentId: "main",
        position: { x: 300, y: 200 },
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "GALLERY_INSERT_COMMIT_FAILED", recovery: "refresh" },
    });
    expect(editor.controller.document.instances).toHaveLength(1);
    await apply(editor, [{ kind: "undo" }]);
    expect(editor.controller.document.instances).toHaveLength(0);
  });
  it("inserts a Gallery hierarchy with its model files and rolls the whole closure back in one undo", async () => {
    const modelText = ".subckt leaf A B\nR0 A B 1k\n.ends leaf\n";
    const imported = await importSpiceSources(
      [
        {
          path: "main.cir",
          bytes: new TextEncoder().encode(
            "* Gallery hierarchy\n.include models.lib\n.subckt child IN OUT\nXLEAF IN OUT leaf\n.ends child\nX1 IN OUT child\nVIN IN 0 1\nRL OUT 0 1k\n.end\n",
          ),
        },
        { path: "models.lib", bytes: new TextEncoder().encode(modelText) },
      ],
      "main.cir",
    );
    expect(
      imported.diagnostics.filter((item) => item.severity === "error"),
    ).toEqual([]);
    const source = imported.project!;
    const editor = await connected({
      projectHost: { fetch: galleryService({ ota: source }) },
    });
    const receipt = await editor.tool("gallery_circuits", {
      action: "insert",
      galleryEntryId: "ota",
      targetDocumentId: "main",
      position: { x: 500, y: 300 },
    });
    expect(receipt, JSON.stringify(receipt)).toMatchObject({
      ok: true,
      importedDocumentIds: [expect.any(String), expect.any(String)],
    });
    expect(editor.controller.project.documents).toHaveLength(3);
    expect(
      editor.controller.document.instances.some(
        (item) => item.netlist?.binding?.kind === "subcircuit",
      ),
    ).toBe(true);
    const files = editor.controller.project.source.files;
    expect(receipt.importedFileIds).toHaveLength(2);
    expect(files.map((file) => file.content?.text)).toContain(modelText);
    for (const format of ["spice", "spectre"]) {
      expect(
        await editor.tool("netlist_code", { action: "read", format }),
      ).toMatchObject({
        ok: true,
        netlist: { status: "ready", text: expect.stringContaining("child") },
      });
    }
    await apply(editor, [{ kind: "undo" }]);
    expect(editor.controller.project.documents).toHaveLength(1);
    expect(editor.controller.document.instances).toHaveLength(0);
    expect(editor.controller.project.source.files).toHaveLength(0);
    const child = source.documents.find((item) => item.name === "child")!;
    const selected = await editor.tool("gallery_circuits", {
      action: "insert",
      galleryEntryId: "ota",
      sourceDocumentId: child.id,
      targetDocumentId: "main",
      position: { x: 500, y: 300 },
    });
    expect(selected).toMatchObject({
      ok: true,
      sourceDocumentId: child.id,
      importedDocumentIds: [expect.any(String)],
    });
    expect(editor.controller.project.documents).toHaveLength(2);
    expect(
      editor.controller.document.instances.some(
        (item) => item.reference === "XLEAF",
      ),
    ).toBe(true);
  });
  it("rejects a legacy Gallery drawing with broken Route label anchors atomically", async () => {
    const editor = await connected({
      projectHost: { fetch: galleryService({ legacy: otaProject() }) },
    });
    const before = serializeProject(editor.controller.project);
    expect(
      await editor.tool("gallery_circuits", {
        action: "insert",
        galleryEntryId: "legacy",
        targetDocumentId: "main",
        position: { x: 500, y: 300 },
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "GALLERY_INSERT_FAILED",
        message: expect.stringContaining(
          "references a Leg outside its copied Route",
        ),
      },
    });
    expect(serializeProject(editor.controller.project)).toBe(before);
  });
  it("normalizes flat and wrapped inputs identically through the shared MCP/CLI boundary", async () => {
    const editor = await connected({
      simulationService: profileService({ id: "test", engine: "ngspice" }),
    });
    const { executeOperation } =
      await import("../../../mcp-server/src/operations");
    const wrapped = await editor.tool("simulation_run", {
      request: { action: "capabilities" },
      requestId: "cap-wrapped",
      detail: "summary",
    });
    const flat = (await executeOperation(
      "simulation_run",
      { operation: "capabilities", requestId: "cap-flat", detail: "summary" },
      editor.session,
    )) as any;
    expect({ ...flat, requestId: wrapped.requestId }).toEqual(wrapped);
    expect(editor.http.simulationCalls.map((r) => r.requestId)).toEqual([
      "cap-wrapped",
      "cap-flat",
    ]);
    const listWrapped = await editor.tool("simulation_source", {
      request: { operation: "list" },
      requestId: "list-wrapped",
      refresh: true,
    });
    const listFlat = (await executeOperation(
      "simulation_source",
      { action: "list", requestId: "list-flat", refresh: true },
      editor.session,
    )) as any;
    expect({ ...listFlat, requestId: listWrapped.requestId }).toEqual(
      listWrapped,
    );
    expect(editor.http.fileCalls.map((r) => r.requestId)).toEqual([
      "list-wrapped",
      "list-flat",
    ]);
  });
  it("connect lists the editor's edit kinds on pairing and counts them on a resume (#1525)", async () => {
    const editor = mcp();
    const reply = async (args: unknown) =>
      (await editor.call("connect", args)).content[0]!.text!;
    const paired = JSON.parse(await reply({ claimCode: "session-1.code" }));
    const { editKinds, ...summary } = paired.capabilities;
    expect(paired.mode).toBe("claimed");
    // The one site this server serves.
    expect(paired.site).toEqual({
      apiOrigin: new URL(editor.http.baseUrl).origin,
      apiOriginSource: "configured",
    });
    expect(editKinds).toContain("transact_document");
    // operations are the Circuit resource's, not the session's whole access.
    expect(summary.resource).toBe("circuit");
    expect(paired.access.scopes).toEqual([...ALL_AGENT_SCOPES]);
    expect(paired.access.tools).toMatchObject({
      circuit: expect.arrayContaining(["apply_actions", "circuit_wire"]),
      project: expect.arrayContaining(["project_cells"]),
      gallery: ["gallery_circuits"],
      simulation: expect.arrayContaining(["simulation"]),
      files: expect.arrayContaining(["export_file", "import_file"]),
    });
    const text = await reply({});
    const resumed = JSON.parse(text);
    expect(resumed).toMatchObject({
      mode: "resumed",
      access: paired.access,
      compatibility: paired.compatibility,
      context: paired.context,
    });
    expect(resumed.capabilities).toEqual({
      ...summary,
      editKindCount: editKinds.length,
      details: { tool: "connect", detail: "full" },
    });
    // A tripwire: the reply is about 3.4 kB here (1.2 kB of it access),
    // 5.6 kB with the edit kinds.
    expect(Buffer.byteLength(text)).toBeLessThan(3_600);
    const asked = await editor.tool("connect", { detail: "full" });
    expect(asked.capabilities).toEqual(paired.capabilities);
    // A narrower grant is reported as granted, never widened.
    const narrow = mcp({ scopes: ["circuit.snapshot", "gallery.publish"] });
    expect(
      (await narrow.tool("connect", { claimCode: "session-1.code" })).access
        .scopes,
    ).toEqual(["circuit.snapshot", "gallery.publish"]);
    expect(await narrow.tool("get_context", {})).toMatchObject({
      workspaceId: null,
      scopes: ["circuit.snapshot", "gallery.publish"],
      revision: 0,
      projectId: "project-1",
      documentId: "main",
    });
    // Three full capability reads of the live editor: about 1 s alone, but
    // past the default 5 s under a parallel run (timed out 10-18 and 10-21).
  }, 20_000);

  it("connect reports an adapter older than the manifest's release, and connects without a manifest (#1844)", async () => {
    const [major] = AGENT_MCP_VERSION.split(".").map(Number);
    const latestVersion = `${major! + 1}.0.0`;
    const served = {
      ...agentMcpBootstrapManifest("https://relay.test"),
      version: latestVersion,
    };
    const outdated = mcp({ relay: { manifest: () => served } });
    expect(
      await outdated.tool("connect", { claimCode: "session-1.code" }),
    ).toMatchObject({
      ok: true,
      compatibility: {
        adapterVersion: AGENT_MCP_VERSION,
        latestVersion,
        status: "outdated",
        upgrade: {
          hosts: {
            codex: served.hosts.codex.command,
            claudeCode: served.hosts.claudeCode.command,
          },
        },
      },
    });
    // The Worker's own manifest names this release: no warning.
    const current = await mcp().tool("connect", {
      claimCode: "session-1.code",
    });
    expect(current.compatibility).toMatchObject({
      latestVersion: AGENT_MCP_VERSION,
      status: "compatible",
    });
    expect(current.compatibility).not.toHaveProperty("upgrade");
    const unreachable = mcp({
      relay: {
        manifest: () => {
          throw new Error("fetch failed");
        },
      },
    });
    const paired = await unreachable.tool("connect", {
      claimCode: "session-1.code",
    });
    expect(paired).toMatchObject({
      ok: true,
      compatibility: { status: "compatible" },
    });
    expect(paired.compatibility).not.toHaveProperty("latestVersion");
  }, 20_000);
  it("reads context, diagnostics and folder names through the editor's lightweight projections", async () => {
    const project = emptyAgentProject();
    const folder = createSimulationFolder({
      id: "small-op",
      name: "OP",
      profileId: "test",
      documentId: "main",
    });
    folder.input.files[0]!.text = "private-source-body";
    project.simulationFolders = [folder];
    const editor = await connected({ project });
    await apply(editor, [place("resistor", "R1", 100)]);
    const { tool, controller, http } = editor;
    expect(await tool("get_context", {})).toMatchObject({
      revision: controller.document.revision,
      instanceCount: 1,
    });
    const diagnostics = await tool("inspect", {
      target: { kind: "diagnostics" },
    });
    expect(diagnostics).toMatchObject({
      revision: controller.document.revision,
      counts: { total: diagnostics.items.length },
    });
    expect(diagnostics.counts.warnings).toBeGreaterThan(0);
    const folders = await tool("simulation_folder", { action: "list" });
    expect(folders).toMatchObject({
      ok: true,
      folders: [{ id: "small-op", name: "OP" }],
    });
    expect(JSON.stringify(folders)).not.toContain("private-source-body");
    expect(snapshotReads(http)).toEqual([
      "bootstrap",
      "state",
      "state",
      "folder-directory",
    ]);
    // The projection carries the same findings as a full Snapshot.
    expect(diagnostics.items).toEqual(
      (await editor.client.refreshSnapshot()).diagnostics,
    );
  });

  it("lists Cloud Projects without leaking storage metadata through the Agent resource", async () => {
    const projects = [
      {
        id: "cloud-ota",
        name: "Reusable OTA",
        revision: 3,
        updatedAt: "2026-09-09T00:00:00.000Z",
        schemaVersion: 23,
      },
    ];
    const { tool, http } = await connected({
      // The Cloud Projects service's answer.
      projectHost: {
        listProjects: async () => ({
          status: "listed",
          projects: projects.map((project) => ({
            ...project,
            saveToken: "private-regional-save-token",
            conflicted: false,
            favorite: true,
            galleryEntryId: null,
          })),
        }),
      },
    });
    expect(await tool("project_cells", { action: "list-projects" })).toEqual({
      apiVersion: "3.0",
      requestId: expect.any(String),
      operation: "list-projects",
      ok: true,
      projects,
    });
    expect(http.projectCalls).toHaveLength(1);
  });

  it("reads the Gallery, Project Code and Netlist through the editor's Project resource", async () => {
    const entries = {
      g1: emptyAgentProject("Gallery RC"),
      g2: emptyAgentProject("Gallery RL"),
    };
    const { tool, http, controller } = await connected({
      project: otaProject(),
      projectHost: { fetch: galleryService(entries) },
    });
    expect(await tool("gallery_circuits", { action: "list" })).toMatchObject({
      ok: true,
      total: 2,
      entries: [
        { id: "g1", name: "Gallery RC" },
        { id: "g2", name: "Gallery RL" },
      ],
    });
    const many = await tool("gallery_circuits", {
      action: "read-many",
      galleryEntryIds: ["g1", "g2"],
    });
    expect(many).toMatchObject({
      ok: true,
      entries: [
        { entry: { id: "g1" }, netlist: { format: "spice" } },
        { entry: { id: "g2" }, netlist: { format: "spice" } },
      ],
      remainingEntryIds: [],
    });
    expect(parseProject(many.entries[1].projectCode).name).toBe("Gallery RL");
    const code = await tool("project_code", { action: "read" });
    expect(code).toMatchObject({
      ok: true,
      structureRevision: controller.project.structureRevision,
    });
    expect(
      parseProject(code.projectCode).documents.map((item) => item.id),
    ).toEqual(controller.project.documents.map((item) => item.id));
    expect(
      await tool("netlist_code", { action: "read", documentId: dutDocumentId }),
    ).toMatchObject({
      ok: true,
      netlist: {
        documentId: dutDocumentId,
        status: "ready",
        text: expect.stringContaining(`.subckt ${dutName}`),
      },
    });
    expect(http.projectCalls.map((request) => request.operation)).toEqual([
      "list-gallery",
      "read-gallery-entries",
      "read-project-code",
      "read-netlist",
    ]);
    expect(http.projectCalls.at(-1)).toMatchObject({
      operation: "read-netlist",
      documentId: dutDocumentId,
    });
  });

  it("a Gallery read with render returns the editor's figure as an image block", async () => {
    const drawn = emptyAgentProject("Telescopic op amp");
    drawn.documents[0]!.instances.push({
      id: "R1",
      reference: "R1",
      symbolId: "resistor",
      placement: { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
    });
    const { call, http } = await connected({
      projectHost: { fetch: galleryService({ "296p9s5vn2": drawn }) },
    });
    const result = await call("gallery_circuits", {
      action: "read",
      galleryEntryId: "296p9s5vn2",
      render: "svg",
    });
    expect(http.projectCalls.at(-1)).toMatchObject({
      operation: "read-gallery-entry",
      render: "svg",
    });
    const [summary, image] = result.content as [
      { type: string; text: string },
      { type: string; data: string; mimeType: string },
    ];
    expect(image).toMatchObject({ type: "image", mimeType: "image/svg+xml" });
    const bytes = Buffer.from(image.data, "base64");
    expect(bytes.toString("utf8")).toContain('data-object-id="R1"');
    // The text keeps the entry and the figure's identity, not its bytes.
    expect(JSON.parse(summary.text)).toMatchObject({
      entry: { id: "296p9s5vn2", name: "Telescopic op amp" },
      figure: {
        documentId: "main",
        mediaType: "image/svg+xml",
        byteLength: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    });
    expect(summary.text).not.toContain(image.data);
  });

  it("loads inspection state once, reuses it, and honors explicit refresh", async () => {
    const editor = await connected();
    await apply(editor, [
      place("nmos", "M1", 100, { parameters: { w: "4u", l: "1u" } }),
      place("resistor", "R1", 400),
    ]);
    await apply(editor, [
      { kind: "connect", from: pin("M1", "D"), to: pin("R1", "1") },
    ]);
    await apply(editor, [
      { kind: "add-label", target: pin("R1", "1"), text: "vout" },
    ]);
    const { tool, controller, http } = editor;
    const m1 = controller.document.instances.find(
      (item) => item.reference === "M1",
    )!;
    expect(
      await tool("inspect", { target: { kind: "object", name: "M1" } }),
    ).toMatchObject({
      id: m1.id,
      reference: "M1",
      symbolId: "nmos",
      parameters: { w: "4u", l: "1u" },
    });
    const vout = controller.document.nets.find((net) =>
      net.terminals.some(
        (terminal) => terminal.instanceId === m1.id && terminal.pinName === "D",
      ),
    )!;
    const hits = await tool("search", { query: "vout", limit: 5 });
    expect(hits.hits).toContainEqual(
      expect.objectContaining({ kind: "net", id: vout.id }),
    );
    // The part's labels are one targeted read (#1518); search reuses the rest.
    expect(snapshotReads(http)).toEqual(["bootstrap", "full", "pins"]);
    await tool("inspect", { target: { kind: "document" }, refresh: true });
    expect(snapshotReads(http)).toEqual(["bootstrap", "full", "pins", "full"]);
  });

  it("inspects selected geometry without requesting a full Snapshot", async () => {
    const editor = await connected();
    await apply(editor, [place("resistor", "R1", 100)]);
    const r1 = editor.controller.document.instances[0]!;
    expect(
      await editor.tool("inspect", {
        target: { kind: "geometry", objectIds: [r1.id] },
      }),
    ).toMatchObject({
      projection: "geometry",
      revision: editor.controller.document.revision,
      objects: [{ kind: "instance", id: r1.id, placement: r1.placement }],
      missingObjectIds: [],
    });
    expect(snapshotReads(editor.http)).toEqual(["bootstrap", "geometry"]);
  });

  it("measures a label's drawn text when asked, so a move can use its width (#1414)", async () => {
    const editor = await connected();
    await apply(editor, [
      place("resistor", "R1", 100, { parameters: { value: "10k" } }),
    ]);
    const label = editor.controller.document.annotations.find(
      (annotation) => annotation.binding?.kind === "instance-reference",
    )!;
    const read = async (textBounds?: boolean) =>
      (
        await editor.tool("inspect", {
          target: {
            kind: "geometry",
            objectIds: [label.id],
            ...(textBounds === undefined ? {} : { textBounds }),
          },
        })
      ).objects[0];
    // Without the option the answer is what released clients parse.
    expect(await read()).not.toHaveProperty("text");
    const { text } = await read(true);
    expect(text.bounds.width).toBeGreaterThan(0);
    expect(text.bounds.height).toBeGreaterThan(0);

    // Its far end, from the width, is where an end-aligned move puts it.
    const end = { x: 40, y: 60 };
    await apply(editor, [
      {
        kind: "move-annotation",
        annotationId: label.id,
        position: end,
        alignment: "end",
      },
    ]);
    const moved = (await read(true)).text;
    expect(moved.position).toEqual(end);
    expect(moved.bounds.width).toBeCloseTo(text.bounds.width, 6);
    expect(moved.bounds.x + moved.bounds.width).toBeLessThanOrEqual(end.x);
    expect(moved.bounds.x + moved.bounds.width).toBeGreaterThan(end.x - 2);
  });

  it("lists a part's labels on inspect, standing where a move puts them (#1518)", async () => {
    const editor = await connected();
    await apply(editor, [
      place("resistor", "R1", 100, {
        parameters: { value: "10k" },
        showValue: true,
      }),
    ]);
    const r1 = editor.controller.document.instances[0]!;
    const labelsOfR1 = async () =>
      (
        await editor.tool("inspect", {
          target: { kind: "object", name: "R1" },
          refresh: true,
        })
      ).annotations as Array<{
        id: string;
        kind: string;
        visible: boolean;
        resolvedText: string;
        position: { x: number; y: number };
      }>;
    const labels = await labelsOfR1();
    // The editor's own labels for R1, each once.
    expect(labels.map((label) => label.id).sort()).toEqual(
      editor.controller.document.annotations
        .filter(
          (annotation) =>
            (annotation.binding?.kind === "instance-reference" ||
              annotation.binding?.kind === "instance-value") &&
            annotation.binding.instanceId === r1.id,
        )
        .map((annotation) => annotation.id)
        .sort(),
    );
    const name = labels.find((label) => label.kind === "instance-label")!;
    expect(name).toMatchObject({ visible: true, resolvedText: "R1" });
    expect(
      labels.find((label) => label.kind === "instance-value")!.resolvedText,
    ).toContain("10k");
    // It stands where the drawn text does ...
    const drawn = (
      await editor.tool("inspect", {
        target: { kind: "geometry", objectIds: [name.id], textBounds: true },
      })
    ).objects[0].text;
    expect(name.position).toEqual(drawn.position);
    // ... and a move to a point reads back as that point.
    await apply(editor, [
      {
        kind: "move-annotation",
        annotationId: name.id,
        position: { x: 40, y: 60 },
      },
    ]);
    expect(
      (await labelsOfR1()).find((label) => label.id === name.id)!.position,
    ).toEqual({ x: 40, y: 60 });
  });

  /** R1, M1, a Port Vout and two VDD markers, with their IDs. */
  async function namedParts() {
    const editor = await connected();
    const marker = (symbol: string, x: number, extra = {}) => ({
      kind: "place-component",
      symbol,
      position: { x, y: -200 },
      ...extra,
    });
    await apply(editor, [
      place("resistor", "R1", 100),
      place("nmos", "M1", 300),
      marker("port", 500, { reference: "Vout" }),
      marker("vdd-port", 100),
      marker("vdd-port", 600),
    ]);
    const instances = editor.controller.document.instances;
    const idOf = (symbolId: string) =>
      instances.find((item) => item.symbolId === symbolId)!.id;
    return {
      editor,
      r1: idOf("resistor"),
      m1: idOf("nmos"),
      vout: idOf("port"),
      vdd: instances
        .filter((item) => item.symbolId === "vdd-port")
        .map((item) => item.id),
    };
  }

  it("reads pins by Reference or Pin name and says which names it could not resolve (#1525)", async () => {
    const { editor, r1, m1, vout, vdd } = await namedParts();
    const read = await editor.tool("inspect", {
      target: { kind: "pins", instanceIds: ["R1", "Vout", m1, "VDD", "Q9"] },
    });
    expect(
      read.instances.map((item: { id: string }) => item.id).sort(),
    ).toEqual([r1, m1, vout].sort());
    expect(read.resolvedNames).toEqual({ R1: r1, Vout: vout });
    expect(read.missingInstanceIds).toEqual(["VDD", "Q9"]);
    expect(read.unresolved).toEqual([
      {
        name: "VDD",
        reason: expect.stringContaining("names 2 parts"),
        candidates: expect.arrayContaining(
          vdd.map((id) => ({ kind: "instance", id, name: "VDD" })),
        ),
      },
      { name: "Q9", reason: expect.stringContaining("No part") },
    ]);
  });

  it("lists each part's id, name, symbol and position in one document read (#1525)", async () => {
    const { editor, r1, vout } = await namedParts();
    const listed = await editor.tool("inspect", {
      target: { kind: "document" },
      detail: "parts",
    });
    expect(listed.parts).toHaveLength(5);
    expect(listed.parts).toEqual(
      expect.arrayContaining([
        {
          id: r1,
          name: "R1",
          symbol: "resistor",
          position: { x: 100, y: 100 },
        },
        expect.objectContaining({ id: vout, name: "Vout", symbol: "port" }),
      ]),
    );
    expect(listed.nets).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Vout" })]),
    );
    expect(listed).not.toHaveProperty("instances");
  });

  it("refuses an unknown name in the shape every tool answers with (#1525)", async () => {
    const { editor, r1 } = await namedParts();
    const refusal = async (target: Record<string, unknown>) => {
      const result = await editor.call("inspect", { target });
      expect(result.isError).toBe(true);
      return parseText(result);
    };
    // Names match exactly, as actions match them; a case slip is pointed out.
    expect(await refusal({ kind: "object", name: "r1" })).toEqual({
      ok: false,
      error: {
        code: "OBJECT_NOT_FOUND",
        message: expect.stringContaining("only in case"),
        recovery: "fix-input",
        reference: "r1",
        candidates: [{ kind: "instance", id: r1, name: "R1" }],
      },
    });
    // A Net target looks at Nets only.
    expect(await refusal({ kind: "net", name: "R1" })).toMatchObject({
      error: { code: "OBJECT_NOT_FOUND", reference: "R1" },
    });
    expect(await refusal({ kind: "connectivity", name: "Q9" })).toMatchObject({
      error: {
        code: "OBJECT_NOT_FOUND",
        message: expect.stringContaining('search {"query":"Q9"}'),
      },
    });
  });

  it("says which ID each placed part got, by its Reference, in the receipt (#1525)", async () => {
    const editor = await connected();
    const sent = snapshotReads(editor.http).length;
    const receipt = await editor.tool("apply_actions", {
      actions: [
        place("resistor", "R1", 100),
        { ...place("capacitor", "C1", 300), id: "c-mine" },
        {
          kind: "place-component",
          symbol: "ground",
          position: { x: 100, y: 300 },
        },
      ],
    });
    const instances = editor.controller.document.instances;
    const idOf = (symbolId: string) =>
      instances.find((item) => item.symbolId === symbolId)!.id;
    expect(receipt).toMatchObject({ ok: true, applied: true });
    expect(receipt.placed).toEqual([
      { id: idOf("resistor"), reference: "R1", symbol: "resistor" },
      { id: "c-mine", reference: "C1", symbol: "capacitor" },
      { id: idOf("ground"), symbol: "ground" },
    ]);
    // Every name was given: nothing was read back.
    expect(snapshotReads(editor.http).length).toBe(sent);

    // A part placed without a Reference is named by the editor, whose
    // receipt says that name: still no read (#2697).
    const unnamed = await editor.tool("apply_actions", {
      actions: [
        {
          kind: "place-component",
          symbol: "resistor",
          position: { x: 500, y: 100 },
        },
      ],
    });
    const added = editor.controller.document.instances.find(
      (item) => item.symbolId === "resistor" && item.reference !== "R1",
    )!;
    expect(unnamed.placed).toEqual([
      { id: added.id, reference: added.reference, symbol: "resistor" },
    ]);
    expect(snapshotReads(editor.http).length).toBe(sent);
  });

  it("never asks a page loaded before it could name placed parts (#2697)", async () => {
    const editor = mcp();
    // An older page lists no "placed" and refuses the field it does not know.
    const answer = editor.http.circuitHandler;
    editor.http.circuitHandler = async (call) => {
      const response = await answer(call);
      return response.ok && response.operation === "capabilities"
        ? {
            ...response,
            capabilities: {
              ...response.capabilities,
              transactionForms: response.capabilities.transactionForms?.filter(
                (form) => form !== "placed",
              ),
            },
          }
        : response;
    };
    expect(
      await editor.tool("connect", { claimCode: "session-1.code" }),
    ).toMatchObject({ ok: true });
    const receipt = await editor.tool("apply_actions", {
      actions: [place("resistor", "R1", 100)],
    });
    expect(receipt).toMatchObject({ ok: true, applied: true });
    expect(receipt).not.toHaveProperty("placed");
    const sent = editor.http.circuitCalls.filter(
      ({ request }) => request.operation === "transact",
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]!.request).not.toHaveProperty("includePlaced");
  });

  it("names the parts a copy or a full transaction placed, with no read (#2697)", async () => {
    const editor = await connected();
    await apply(editor, [place("resistor", "R1", 100)]);
    const original = editor.controller.document.instances.find(
      (item) => item.reference === "R1",
    )!;
    const sent = snapshotReads(editor.http).length;
    const copied = await editor.tool("circuit_selection", {
      actions: [
        {
          kind: "copy",
          selection: { instanceIds: [original.id] },
          offset: { x: 0, y: 200 },
        },
      ],
    });
    const copy = editor.controller.document.instances.find(
      (item) => item.symbolId === "resistor" && item.id !== original.id,
    )!;
    expect(copy.reference).not.toBe("R1");
    expect(copied.placed).toEqual([
      { id: copy.id, reference: copy.reference, symbol: "resistor" },
    ]);

    const transacted = await editor.tool("advanced_transact", {
      command: {
        kind: "place-components",
        instances: [
          {
            id: "c-full",
            symbolId: "capacitor",
            placement: {
              position: { x: 500, y: 100 },
              rotation: 0,
              mirror: "none",
            },
          },
        ],
      },
    });
    const capacitor = editor.controller.document.instances.find(
      (item) => item.id === "c-full",
    )!;
    expect(capacitor.reference).toMatch(/^C\d+$/u);
    expect(transacted.placed).toEqual([
      { id: "c-full", reference: capacitor.reference, symbol: "capacitor" },
    ]);
    // A full transaction may bootstrap its revision; it never reads names.
    expect(snapshotReads(editor.http).slice(sent)).not.toContain("pins");
  });

  it("finds ground by GND, VSS or gnd, as the netlist names its pin (#1515)", async () => {
    const editor = await connected();
    // R1 from a Port IN to ground: a Cell the netlist can write.
    await apply(editor, [
      place("resistor", "R1", 300, { parameters: { value: "1k" } }),
      {
        kind: "place-component",
        symbol: "port",
        reference: "IN",
        position: { x: 100, y: 100 },
      },
      {
        kind: "place-component",
        symbol: "ground",
        id: "tail-ground",
        position: { x: 300, y: 300 },
      },
    ]);
    await apply(editor, [
      {
        kind: "connect",
        from: pin("R1", "1"),
        to: { kind: "pin", instance: "IN", pin: "P" },
      },
      {
        kind: "connect",
        from: pin("R1", "2"),
        to: {
          kind: "pin",
          instance: { kind: "instance", id: "tail-ground" },
          pin: "0",
        },
      },
    ]);
    const inspect = (kind: string, name: string) =>
      editor.tool("inspect", { target: { kind, name } });
    const ground = await inspect("net", "0");
    expect(ground).not.toHaveProperty("matchedAs");
    for (const name of ["GND", "VSS", "gnd"])
      expect(await inspect("object", name)).toMatchObject({
        id: ground.id,
        name: "0",
        matchedAs: "ground",
        note: expect.stringContaining("VSS"),
      });
    expect(await inspect("connectivity", "vss")).toMatchObject({
      id: ground.id,
      terminalsResolved: expect.arrayContaining([{ instance: "R1", pin: "2" }]),
    });
    const pinsOf = async () =>
      (
        await editor.tool("netlist_code", { action: "read", format: "spice" })
      ).netlist.text
        .match(/^\.subckt \S+ (.*)$/mu)?.[1]
        ?.split(/\s+/u);
    expect(await pinsOf()).toContain("VSS");

    // A Port named VSS is that Net; ground's pin is then GND, and GND finds it.
    await apply(editor, [
      {
        kind: "place-component",
        symbol: "port",
        reference: "VSS",
        position: { x: 600, y: 300 },
      },
    ]);
    expect(await inspect("net", "VSS")).not.toHaveProperty("matchedAs");
    expect(await inspect("net", "vss")).toMatchObject({
      ok: false,
      error: { candidates: [{ kind: "net", name: "VSS" }] },
    });
    expect(await inspect("net", "GND")).toMatchObject({
      name: "0",
      matchedAs: "ground",
    });
    expect(await pinsOf()).toEqual(expect.arrayContaining(["GND", "VSS"]));
  });

  it("apply_actions commits nothing of a list needing several transactions when one fails, in one request", async () => {
    const editor = await connected();
    await apply(editor, [place("resistor", "R1", 100)]);
    const { call, controller, http } = editor;
    const before = structuredClone(controller.document);
    const sent = transacts(http);
    const result = await call("apply_actions", {
      actions: [
        place("capacitor", "C1", 300),
        {
          kind: "connect",
          from: pin("R1", "2"),
          to: { kind: "net", net: "Vout" },
        },
      ],
    });
    expect(result.isError).toBe(true);
    expect(parseText(result)).toMatchObject({
      ok: false,
      stage: "commit",
      code: "EDIT_PRECONDITION",
      actionIndex: 1,
      actionKind: "connect",
      message: expect.stringContaining(
        "transaction 2 failed, so the 1 before it were taken back and nothing changed",
      ),
      revision: controller.document.revision,
    });
    // The editor ran both transactions for the one request and kept neither.
    expect(transacts(http)).toBe(sent + 1);
    expect(controller.document).toEqual(before);
    expect(controller.canRedo).toBe(false);
  });

  it("allows advanced transactions without a resource-read ceremony", async () => {
    const editor = await connected();
    await apply(editor, [place("resistor", "R1", 100)]);
    const { tool, controller, http } = editor;
    const r1 = controller.document.instances[0]!;
    const revision = controller.document.revision;
    expect(
      await tool("advanced_transact", {
        edits: [
          {
            kind: "move_instance",
            instanceId: r1.id,
            position: { x: 300, y: 200 },
          },
        ],
      }),
    ).toMatchObject({ ok: true, revision: revision + 1 });
    expect(controller.document.instances[0]!.placement?.position).toEqual({
      x: 300,
      y: 200,
    });
    expect(http.projectCalls).toEqual([]);
    expect(http.fileCalls).toEqual([]);
  });

  it("keeps a drawing without provenance separate from an unexportable reference check", async () => {
    const editor = await connected();
    const { tool } = editor;
    await apply(editor, [place("opamp", "X1", 100)]);
    expect(await tool("review_delivery", {})).toMatchObject({
      ok: false,
      error: { code: "REVIEW_SOURCE_UNAVAILABLE" },
    });
    expect(await tool("netlist_code", { action: "read" })).toMatchObject({
      ok: true,
      exportStatus: "blocked",
      netlist: { text: null },
    });
    expect(
      await tool("verify", { expectedNetlist: { text: "R1 in out 1k" } }),
    ).toMatchObject({
      checks: { reference: "blocked", simulation: "not-run" },
      comparison: { status: "inconclusive" },
    });
  });

  it("guards the complete working copy at both MCP and direct Project entry points", async () => {
    const confirmations: string[] = [];
    let approved = false;
    const editor = await connected({
      projectHost: {
        confirmEffect: (message) => {
          confirmations.push(message);
          return approved;
        },
      },
    });
    const { tool, client } = editor;
    const read = await tool("project_code", { action: "read" });
    expect(read.expectedProjectDigest).toMatch(/^[0-9a-f]{64}$/);
    const code = JSON.parse(read.projectCode);
    code.name = "Replacement";
    const request = { action: "replace", projectCode: JSON.stringify(code) };
    expect(await tool("project_code", request)).toMatchObject({ ok: false });
    expect(confirmations).toHaveLength(0);
    const expectedStructureRevision = read.structureRevision;
    const original = {
      ...request,
      expectedStructureRevision,
      expectedProjectDigest: read.expectedProjectDigest,
    };
    expect(
      await client.projectResource({
        apiVersion: "3.0",
        requestId: "legacy",
        operation: "replace-project-code",
        projectCode: request.projectCode,
        expectedStructureRevision,
      }),
    ).toMatchObject({ ok: false, error: { code: "USER_INTENT_REQUIRED" } });
    expect(confirmations[0]).toContain("project-1");
    approved = true;
    await apply(editor, [place("resistor", "R1", 100)]);
    expect(await tool("project_code", original)).toMatchObject({
      ok: false,
      error: { code: "PROJECT_TARGET_CHANGED" },
    });
    const fresh = await tool("project_code", { action: "read" });
    expect(JSON.parse(fresh.projectCode).documents[0].instances).toHaveLength(
      1,
    );
    expect(
      await tool("project_code", {
        ...original,
        expectedStructureRevision: fresh.structureRevision,
        expectedProjectDigest: fresh.expectedProjectDigest,
      }),
    ).toMatchObject({ ok: true, applied: true });
    expect(
      JSON.parse((await tool("project_code", { action: "read" })).projectCode)
        .name,
    ).toBe("Replacement");
    expect(confirmations).toHaveLength(2);
  });

  it("verify refreshes and reports the objects a person changed", async () => {
    const editor = await connected();
    await apply(editor, [
      place("resistor", "R1", 100),
      place("resistor", "R2", 300),
    ]);
    const { tool, client, controller, http } = editor;
    const instance = (reference: string) =>
      controller.document.instances.find(
        (item) => item.reference === reference,
      )!;
    const [r1, r2] = [instance("R1"), instance("R2")];
    // The Agent has read the Document; then a person moves R2.
    await client.refreshSnapshot();
    personEdits(controller, [
      {
        kind: "move_instance",
        instanceId: r2.id,
        position: { x: 500, y: 300 },
      },
    ]);
    const value = await tool("verify", {});
    const { diagnostics } = client.cachedSnapshot()!;
    const count = (severity: string) =>
      diagnostics.filter((item) => item.severity === severity).length;
    expect(value).toMatchObject({
      revision: controller.document.revision,
      errors: count("error"),
      warnings: count("warning"),
    });
    expect(value.changedObjectIds).toContain(r2.id);
    expect(value.changedObjectIds).not.toContain(r1.id);
    // No expected netlist, so no export was read.
    expect(http.projectCalls).toHaveLength(0);
  });

  it("render returns the editor's SVG as an image block plus a compact summary", async () => {
    const editor = await connected();
    await apply(editor, [place("resistor", "R1", 100)]);
    const result = await editor.call("render", { mode: "formal" });
    expect(result.content).toHaveLength(2);
    const [summary, image] = result.content as [
      { type: string; text: string },
      { type: string; data: string; mimeType: string },
    ];
    expect(image).toMatchObject({ type: "image", mimeType: "image/svg+xml" });
    const bytes = Buffer.from(image.data, "base64");
    const svg = bytes.toString("utf8");
    expect(svg).toMatch(/^<svg/u);
    expect(svg).toContain(
      `data-object-id="${editor.controller.document.instances[0]!.id}"`,
    );
    expect(JSON.parse(summary.text)).toEqual({
      revision: editor.controller.document.revision,
      mode: "formal",
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      diagnostics: expect.any(Number),
      // Node has no page to draw the PNG: the SVG stands alone, and says why.
      pngOmitted: expect.stringContaining("export_file"),
    });
  });

  it("creates an ngspice template for a Cell of the live Project from the selected Profile", async () => {
    const engine = "ngspice" as const;
    const editor = await connected({
      project: otaProject(),
      simulationService: profileService({ id: "selected", engine }),
    });
    const { tool, controller, http } = editor;
    const structureRevision = controller.project.structureRevision;
    const created = await tool("simulation_folder", {
      action: "create",
      name: "Bias",
      profileId: "selected",
      rootDocumentId: dutDocumentId,
      dut: { name: dutName, ports: dutPorts },
    });
    expect(created).toMatchObject({
      ok: true,
      dut: {
        name: dutName,
        ports: dutPorts,
        subckt: expect.stringContaining(`.subckt ${dutName}`),
      },
    });
    // The receipt is about the folder, not the open drawing (#1231).
    expect(Object.keys(created)[0]).toBe("folder");
    expect(created).not.toHaveProperty("diagnostics");
    expect(created).not.toHaveProperty("diagnosticDelta");
    expect(snapshotReads(http)).toEqual(["bootstrap", "full"]);
    expect(controller.project.structureRevision).toBe(structureRevision + 1);
    const folder = controller.project.simulationFolders.find(
      (item) => item.id === created.folder.id,
    )!;
    expect(folder).toMatchObject({
      name: "Bias",
      input: {
        circuitBindings: [
          { documentId: dutDocumentId, emission: "subcircuit" },
        ],
      },
    });
    expect(folder.input.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: "run.cir",
          text: expect.stringContaining(".control\n"),
        }),
        expect.objectContaining({
          path: "testbench.spice",
          text: expect.stringContaining(
            `XDUT ${dutPorts.join(" ")} ${dutName}`,
          ),
        }),
      ]),
    );
    const after = structuredClone(controller.project);
    expect(
      await tool("simulation_folder", {
        action: "create",
        name: "Unknown",
        profileId: "unknown",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_PROFILE_UNAVAILABLE" },
    });
    expect(controller.project).toEqual(after);
  });

  it("creates a folder on the Profile qualified for its Cell's devices when none is named (#1349)", async () => {
    // The SIN testbench also holds a varactor no Profile qualifies.
    const project = otaProject();
    project.documents
      .find((document) => document.id === "document-ota-5t-testbench-sin")!
      .instances.push({
        id: "varactor",
        reference: "C9",
        symbolId: "capacitor",
        placement: null,
        netlist: {
          binding: {
            kind: "model",
            deviceClass: "capacitor",
            name: "sky130_fd_pr__cap_var_lvt",
          },
          parameters: {},
        },
      });
    // As Production advertises them: SKY130 names the SKY130 devices it
    // qualifies, SG13G2 names none of them.
    const { tool, controller } = await connected({
      project,
      simulationService: profileService(
        { id: "sg13g2", engine: "ngspice" },
        {
          id: "sky130",
          engine: "ngspice",
          devices: ["sky130_fd_pr__nfet_01v8", "sky130_fd_pr__pfet_01v8"],
        },
      ),
    });
    const created = await tool("simulation_folder", {
      action: "create",
      name: "Bias",
      rootDocumentId: dutDocumentId,
    });
    expect(created).toMatchObject({
      ok: true,
      folder: { name: "Bias", profileId: "sky130", engine: "ngspice" },
    });
    const folder = controller.project.simulationFolders.find(
      (item) => item.id === created.folder.id,
    )!;
    const config = readSimulationExperimentConfig(folder);
    expect(config.ok && config.config.environment.profileId).toBe("sky130");
    // No Profile qualifies the varactor: the folder is the author's
    // Testbench, with no configuration, and the candidates are named (#2110).
    const sin = await tool("simulation_folder", {
      action: "create",
      name: "SIN",
      rootDocumentId: "document-ota-5t-testbench-sin",
    });
    expect(sin).toMatchObject({
      ok: true,
      folder: {
        name: "SIN",
        entry: "testbench.spice",
        profileCandidates: ["sg13g2", "sky130"],
      },
    });
    expect(sin.folder).not.toHaveProperty("profileId");
    const testbench = controller.project.simulationFolders.find(
      (item) => item.id === sin.folder.id,
    )!;
    expect(testbench.input.files.map((file) => file.path)).toEqual([
      "testbench.spice",
      "canvas-test-origin.json",
    ]);
    expect(
      testbench.input.files.some(
        (file) => file.path === testbench.input.configPath,
      ),
    ).toBe(false);
    // A hosted-run template still needs its Profile and changes nothing.
    const before = structuredClone(controller.project);
    expect(
      await tool("simulation_folder", {
        action: "create",
        name: "SIN AC",
        rootDocumentId: "document-ota-5t-testbench-sin",
        template: "ac",
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "SIMULATION_PROFILE_REQUIRED",
        candidates: ["sg13g2", "sky130"],
      },
    });
    expect(controller.project).toEqual(before);
  });

  it("creates an author's Testbench without asking for any Profile (#2110)", async () => {
    const { tool, controller } = await connected({
      project: otaProject(),
      simulationService: profileService({ id: "sky130", engine: "ngspice" }),
    });
    const created = await tool("simulation_folder", {
      action: "create",
      name: "Gain",
      rootDocumentId: dutDocumentId,
      template: "testbench",
    });
    expect(created).toMatchObject({
      ok: true,
      folder: { entry: "testbench.spice" },
      dut: { ports: expect.any(Array) },
    });
    expect(created.folder).not.toHaveProperty("profileId");
    const folder = controller.project.simulationFolders.find(
      (item) => item.id === created.folder.id,
    )!;
    expect(folder.input.files[0]!.text).toMatch(/^XDUT /mu);
    expect(
      await tool("simulation_folder", {
        action: "create",
        name: "Both",
        template: "testbench",
        profileId: "sky130",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_TESTBENCH_PROFILE" },
    });
  });

  it("shares one Testbench between a person and an Agent, with one Undo timeline (#2110)", async () => {
    const { tool, controller } = await connected({ project: otaProject() });
    const created = await tool("simulation_folder", {
      action: "create",
      name: "Gain",
      rootDocumentId: dutDocumentId,
      template: "testbench",
    });
    const owner = { kind: "project-folder", folderId: created.folder.id };
    const folder = () =>
      controller.project.simulationFolders.find(
        (item) => item.id === created.folder.id,
      )!;
    // The person writes a Spec the way the Testbench view does: one
    // Project edit replacing the folder.
    const spec = "* @spec gain >= 60 unit=dB\n";
    const human = folder();
    expect(
      controller.dispatchProjectTransaction({
        transactionId: "edit-testbench-source",
        projectId: controller.project.id,
        expectedStructureRevision: controller.project.structureRevision,
        actor: { kind: "human", id: "human-local" },
        edits: [
          {
            kind: "upsert_simulation_folder",
            folder: {
              ...human,
              input: {
                ...human.input,
                files: [
                  {
                    path: "testbench.spice",
                    text: spec + human.input.files[0]!.text,
                  },
                ],
              },
            },
          },
        ],
      }),
    ).toMatchObject({ ok: true, applied: true });
    // The Agent reads the person's text and appends a load after it.
    const read = await tool("simulation_source", {
      request: {
        action: "read",
        owner,
        path: "testbench.spice",
        detail: "text",
      },
    });
    expect(read).toMatchObject({ ok: true });
    expect(JSON.stringify(read)).toContain("@spec gain >= 60 unit=dB");
    const edited = await tool("simulation_edit", {
      request: {
        action: "update",
        owner,
        expectedRevision: controller.project.structureRevision,
        writes: [
          {
            path: "testbench.spice",
            text: `${folder().input.files[0]!.text}CL OUT 0 1p\n`,
          },
        ],
      },
    });
    expect(edited).toMatchObject({ ok: true });
    expect(folder().input.files[0]!.text).toContain("CL OUT 0 1p");
    // The person's Undo takes back the Agent's edit, then their own.
    controller.transact([{ kind: "undo" }]);
    expect(folder().input.files[0]!.text).not.toContain("CL OUT 0 1p");
    expect(folder().input.files[0]!.text.startsWith(spec)).toBe(true);
    controller.transact([{ kind: "undo" }]);
    expect(folder().input.files[0]!.text.startsWith(spec)).toBe(false);
    // A stale revision is refused, never applied over newer text.
    expect(
      await tool("simulation_edit", {
        request: {
          action: "update",
          owner,
          expectedRevision: 0,
          writes: [{ path: "testbench.spice", text: "* overwrite\n" }],
        },
      }),
    ).toMatchObject({ ok: false });
    expect(folder().input.files[0]!.text).not.toBe("* overwrite\n");
  });

  it("manages source experiments without replacing authored bytes during rename/clone", async () => {
    const project = otaProject();
    const authored = createSimulationFolder({
      id: "s",
      name: "OP",
      profileId: "test",
      documentId: dutDocumentId,
    });
    authored.input.files[0]!.text =
      "* custom 🧪\r\n.control\r\nrepeat 2\r\nop\r\nend\r\n.endc\r\n.end";
    project.simulationFolders.push(structuredClone(authored));
    const editor = await connected({
      project,
      simulationService: profileService({ id: "test", engine: "ngspice" }),
    });
    const { tool, controller } = editor;
    const folder = (id: string) =>
      controller.project.simulationFolders.find((item) => item.id === id);
    expect(
      await tool("simulation_folder", {
        action: "update",
        folderId: "s",
        name: "Bias",
      }),
    ).toMatchObject({ ok: true });
    expect(folder("s")).toEqual({ ...authored, name: "Bias" });
    expect(
      await tool("simulation_folder", {
        action: "clone",
        folderId: "s",
        newFolderId: "copy",
        name: "AC",
      }),
    ).toMatchObject({
      ok: true,
      folder: { id: "copy", name: "AC", entry: authored.input.entry },
    });
    expect(folder("copy")).toEqual({ ...authored, id: "copy", name: "AC" });
    expect(
      await tool("simulation_folder", {
        action: "create",
        folderId: "text",
        name: "Native",
        profileId: "test",
      }),
    ).toMatchObject({ ok: true });
    expect(folder("text")).toMatchObject({
      version: 4,
      input: {
        kind: "source",
        circuitBindings: [],
        files: expect.arrayContaining([
          expect.objectContaining({
            path: "run.cir",
            text: expect.stringContaining(".control\n"),
          }),
        ]),
      },
    });
    const unchanged = async (args: Record<string, unknown>, error: object) => {
      const before = structuredClone(controller.project);
      expect(await tool("simulation_folder", args)).toMatchObject({
        ok: false,
        error,
      });
      expect(controller.project).toEqual(before);
    };
    await unchanged(
      {
        action: "create",
        folderId: "bad-dut",
        name: "Bad DUT",
        profileId: "test",
        rootDocumentId: dutDocumentId,
        dut: { name: dutName, ports: ["in\ncontrol"] },
      },
      { code: "SIMULATION_HELPER_INPUT_INVALID", recovery: "fix-input" },
    );
    expect(
      await tool("simulation_folder", {
        action: "create",
        folderId: "dut-text",
        name: "DUT text",
        profileId: "test",
        rootDocumentId: dutDocumentId,
        dut: { name: dutName, ports: dutPorts },
      }),
    ).toMatchObject({ ok: true });
    expect(folder("dut-text")).toMatchObject({
      input: {
        circuitBindings: [
          { documentId: dutDocumentId, emission: "subcircuit" },
        ],
        files: expect.arrayContaining([
          expect.objectContaining({
            path: "testbench.spice",
            text: expect.stringContaining(
              `XDUT ${dutPorts.join(" ")} ${dutName}`,
            ),
          }),
        ]),
      },
    });
    // Issue #1259: the Cell's own port names in another order would wire
    // the testbench to the wrong pins by position.
    await unchanged(
      {
        action: "create",
        folderId: "dut-swapped",
        name: "DUT swapped",
        profileId: "test",
        rootDocumentId: dutDocumentId,
        dut: {
          name: dutName,
          ports: [dutPorts[1]!, dutPorts[0]!, ...dutPorts.slice(2)],
        },
      },
      {
        code: "SIMULATION_DUT_PORT_ORDER_MISMATCH",
        message: expect.stringContaining(
          `${dutPorts[1]} is at position 1, the Cell's 2`,
        ),
      },
    );
    // Names that are not the Cell's ports are the testbench's own nodes.
    const aliases = ["vdd_tb", ...dutPorts.slice(1)];
    expect(
      await tool("simulation_folder", {
        action: "create",
        folderId: "dut-alias",
        name: "DUT alias",
        profileId: "test",
        rootDocumentId: dutDocumentId,
        dut: { name: dutName, ports: aliases },
      }),
    ).toMatchObject({ ok: true, dut: { ports: aliases } });
    expect(folder("dut-alias")).toMatchObject({
      input: {
        files: expect.arrayContaining([
          expect.objectContaining({
            path: "testbench.spice",
            text: expect.stringContaining(
              `XDUT ${aliases.join(" ")} ${dutName}`,
            ),
          }),
        ]),
      },
    });
    await unchanged(
      { action: "update", folderId: "s" },
      { code: "SIMULATION_FOLDER_UPDATE_EMPTY" },
    );
  });

  it("keeps legacy JSON helpers off a native experiment and edits a v1 one in place", async () => {
    const project = emptyAgentProject();
    const native = createSimulationFolder({
      id: "s",
      name: "Program",
      profileId: "test",
      documentId: "main",
    });
    // The retained v1 compatibility lane.
    const legacy = createSimulationFolder({
      id: "legacy",
      name: "Legacy",
      profileId: "test",
      documentId: "main",
    });
    legacy.input.files.find((file) => file.path === "experiment.json")!.text =
      JSON.stringify({ version: 1, environment: { profileId: "test" } });
    project.simulationFolders = structuredClone([native, legacy]);
    const editor = await connected({ project });
    await apply(editor, [place("nmos", "M1", 100)]);
    const { tool, controller } = editor;
    const folder = (id: string) =>
      controller.project.simulationFolders.find((item) => item.id === id)!;
    for (const name of [
      "simulation_output",
      "simulation_measurement",
      "simulation_device_operating_point",
    ])
      expect(await tool(name, { action: "list", folderId: "s" })).toMatchObject(
        {
          ok: false,
          error: { code: "SIMULATION_NATIVE_CODE_REQUIRED" },
        },
      );
    expect(
      await tool("simulation_output", {
        action: "upsert",
        folderId: "s",
        label: "Vout",
        expression: { kind: "vector", vector: "v(out)" },
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_NATIVE_CODE_REQUIRED" },
    });
    expect(folder("s")).toEqual(native);
    expect(
      await tool("simulation_output", {
        action: "upsert",
        folderId: "legacy",
        outputId: "gain",
        label: "Gain",
        expression: {
          kind: "db20",
          operand: { kind: "vector", vector: "v(out)" },
        },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await tool("simulation_measurement", {
        action: "upsert",
        folderId: "legacy",
        measurementId: "gain-at-1k",
        label: "Gain at 1 kHz",
        analysis: "ac",
        outputId: "gain",
        method: { kind: "sample-at", coordinate: 1000 },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await tool("simulation_device_operating_point", {
        action: "upsert",
        folderId: "legacy",
        deviceOperatingPointId: "m1",
        targetDocumentId: "main",
        instanceId: controller.document.instances[0]!.id,
        occurrence: [],
        circuit: { bindingId: "circuit", callPath: [] },
      }),
    ).toMatchObject({ ok: true });
    const config = readSimulationExperimentConfig(folder("legacy"));
    if (!config.ok) throw new Error(config.message);
    expect(config.config).toMatchObject({
      outputs: [{ id: "gain" }],
      measurements: [{ id: "gain-at-1k" }],
      deviceOperatingPoints: [
        { id: "m1", circuit: { bindingId: "circuit", callPath: [] } },
      ],
    });
    const runFile = (item: CircuitProject["simulationFolders"][number]) =>
      item.input.files.find((file) => file.path === "run.cir")!.text;
    expect(runFile(folder("legacy"))).toBe(runFile(legacy));
    expect(folder("legacy").input).not.toHaveProperty("analyses");
    expect(folder("s")).toEqual(native);
  });

  it("returns recoverable errors for a broken configuration and lets the same session repair it", async () => {
    const project = emptyAgentProject();
    const broken = createSimulationFolder({
      id: "s",
      name: "Draft",
      profileId: "test",
    });
    broken.input.files.find(
      (file) => file.path === broken.input.configPath,
    )!.text = "{";
    project.simulationFolders = [broken];
    const { tool, controller } = await connected({ project });
    expect(
      await tool("simulation_output", { action: "list", folderId: "s" }),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_CONFIG_INVALID", recovery: "fix-input" },
    });
    expect(
      await tool("simulation_folder", { action: "get", folderId: "s" }),
    ).toMatchObject({
      ok: true,
      folder: {
        input: {
          files: expect.arrayContaining([
            { path: "experiment.json", text: "{" },
          ]),
        },
      },
    });
    const repaired = createSimulationFolder({
      id: "s",
      name: "Repaired",
      profileId: "test",
    }).input;
    expect(
      await tool("simulation_folder", {
        action: "update",
        folderId: "s",
        input: repaired,
      }),
    ).toMatchObject({ ok: true });
    expect(controller.project.simulationFolders[0]!.input).toEqual(repaired);
    expect(
      await tool("simulation_output", { action: "list", folderId: "s" }),
    ).toMatchObject({
      ok: false,
      error: { code: "SIMULATION_NATIVE_CODE_REQUIRED" },
    });
  });
});

describe("expected-netlist verification against the live editor's export", () => {
  it("refuses to combine diagnostics with a netlist from a changed drawing", async () => {
    const editor = await connected();
    const read = editor.client.projectResource.bind(editor.client);
    vi.spyOn(editor.client, "projectResource").mockImplementationOnce(
      async (request) => {
        await apply(editor, [place("resistor", "R1", 100)]);
        return read(request);
      },
    );
    expect(
      await editor.tool("verify", {
        expectedNetlist: { text: "R1 in out 1k" },
      }),
    ).toMatchObject({
      checks: { reference: "stale" },
      comparison: { status: "inconclusive" },
    });
  });

  it("uses one read-only export of the editor's Cell, hides detail by default and never stages", async () => {
    const editor = await connected();
    await apply(editor, [
      place("port", "I", 100),
      place("resistor", "R1", 200, {
        rotation: 270,
        parameters: { value: "1u" },
      }),
      place("port", "O", 400, { rotation: 180 }),
    ]);
    await apply(editor, [
      { kind: "connect", from: cellPin(editor, "I"), to: pin("R1", "1") },
      { kind: "connect", from: pin("R1", "2"), to: cellPin(editor, "O") },
    ]);
    const { client, controller, http } = editor;
    expect(
      (await editor.tool("netlist_code", { action: "read" })).netlist.text,
    ).toMatch(/^R1 I O 1u$/mu);
    const before = structuredClone(controller.project);
    const reads = http.projectCalls.length;
    const reference = (value: string) =>
      `.subckt a I O\nR1 I O ${value}\n.ends a`;
    const equal = await compareExpectedNetlist(client, "main", {
      text: reference("1000n"),
    });
    expect(equal).toMatchObject({
      status: "equal",
      structureRevision: controller.project.structureRevision,
    });
    expect(equal).not.toHaveProperty("differences");
    expect(http.projectCalls.slice(reads)).toEqual([
      expect.objectContaining({
        operation: "read-netlist",
        rootDocumentId: "main",
      }),
    ]);
    expect(
      await compareExpectedNetlist(
        client,
        "main",
        { text: reference("1.001u") },
        true,
      ),
    ).toMatchObject({
      status: "different",
      counts: { parameter: 1, connection: 0 },
      differences: [
        expect.objectContaining({
          kind: "parameter",
          actual: "1u",
          expected: "1.001u",
        }),
      ],
    });
    const bad = await compareExpectedNetlist(client, "main", {
      text: ".subckt nope A B\n.invalid opaque\n.ends nope",
    });
    expect(bad.status).toBe("inconclusive");
    // One read-only export per comparison; nothing staged or changed.
    expect(http.projectCalls).toHaveLength(reads + 3);
    expect(http.fileCalls).toEqual([]);
    expect(controller.project).toEqual(before);
  });

  it("says first whether the wiring matches the editor's export, and skips the checks asked to be skipped", async () => {
    // A SKY130 Project, as the editor places parts in one.
    const preferences = createDefaultNetlistExportPreferences();
    const editor = await connected({
      planning: {
        processModelTarget: (project, symbolId) =>
          placementModelTarget(project, preferences, symbolId),
        processFill: (project, documentId, edits) =>
          placementProcessFill(project, preferences, documentId, edits),
      },
    });
    await apply(editor, [
      ...["OUT", "IN", "VSS"].map((name, i) => ({
        kind: "place-component",
        symbol: "port",
        reference: name,
        position: { x: 100, y: 100 + i * 200 },
      })),
      {
        kind: "place-component",
        symbol: "nmos",
        reference: "M1",
        parameters: { w: "1u", l: "150n" },
        position: { x: 500, y: 300 },
      },
    ]);
    const m1 = (name: string) => pin("M1", name);
    await apply(editor, [
      { kind: "connect", from: m1("D"), to: cellPin(editor, "OUT") },
      { kind: "connect", from: m1("G"), to: cellPin(editor, "IN") },
      { kind: "connect", from: m1("S"), to: cellPin(editor, "VSS") },
      { kind: "connect", from: m1("B"), to: m1("S") },
    ]);
    // The editor exports the transistor as its reviewed subcircuit.
    expect(
      (await editor.tool("netlist_code", { action: "read" })).netlist.text,
    ).toMatch(/^XM1 OUT IN VSS VSS sky130_fd_pr__nfet_01v8 l=0\.15 w=1\b/mu);
    // The Gallery's netlist binds the same transistor to the model by name,
    // in its own port order.
    const text =
      ".subckt pair IN OUT VSS\nM1 OUT IN VSS VSS sky130_fd_pr__nfet_01v8 l=150n w=1u\n.ends pair";
    const result = await compareExpectedNetlist(editor.client, "main", {
      text,
    });
    expect(Object.keys(result).slice(0, 3)).toEqual([
      "summary",
      "status",
      "topology",
    ]);
    expect(result).toMatchObject({
      summary: "topology equal; 1 port-order, 1 binding-style differences",
      status: "different",
      topology: "equal",
      counts: { "port-order": 1, binding: 1, device: 0, connection: 0 },
    });
    expect(
      await compareExpectedNetlist(editor.client, "main", {
        text,
        compare: { portOrder: false, bindings: false },
      }),
    ).toMatchObject({ summary: "equal", status: "equal" });
  });

  it("names the action that orders a Cell's Pins as the reference lists them (#2349)", async () => {
    const editor = await connected();
    await apply(editor, [
      ...["VDD", "VSS", "CLK", "Vinp", "Vinn"].map((name, i) => ({
        kind: "place-component",
        symbol: "port",
        reference: name,
        position: { x: 100, y: 100 + i * 100 },
      })),
      ...["R1", "R2", "R3"].map((name, i) =>
        place("resistor", name, 300 + i * 100),
      ),
    ]);
    await apply(editor, [
      { kind: "connect", from: pin("R1", "1"), to: cellPin(editor, "VDD") },
      { kind: "connect", from: pin("R1", "2"), to: cellPin(editor, "Vinp") },
      { kind: "connect", from: pin("R2", "1"), to: cellPin(editor, "Vinn") },
      { kind: "connect", from: pin("R2", "2"), to: cellPin(editor, "VSS") },
      { kind: "connect", from: pin("R3", "1"), to: cellPin(editor, "CLK") },
      { kind: "connect", from: pin("R3", "2"), to: pin("R1", "2") },
    ]);
    const reference = {
      text: ".subckt comp VDD VSS Vinp Vinn CLK\nR1 VDD Vinp 1k\nR2 Vinn VSS 1k\nR3 CLK Vinp 1k\n.ends comp",
      compare: { parameters: false },
    };
    const fix = {
      cell: "comp",
      documentId: "main",
      tool: "circuit_transform",
      action: {
        kind: "set-cell-pin-order",
        pins: ["VDD", "VSS", "Vinp", "Vinn", "CLK"],
      },
    };
    expect(
      await compareExpectedNetlist(editor.client, "main", reference),
    ).toMatchObject({
      summary: "topology equal; 1 port-order difference",
      fixes: [fix],
    });
    // The fix, sent as it reads, through the tool it names.
    expect(
      await editor.tool(fix.tool, { actions: [fix.action] }),
    ).toMatchObject({ ok: true });
    const after = await compareExpectedNetlist(
      editor.client,
      "main",
      reference,
    );
    expect(after).toMatchObject({ summary: "equal", status: "equal" });
    expect(after).not.toHaveProperty("fixes");
    // A Pin the Cell lacks, or one named twice, is refused with why, and
    // changes nothing.
    const order = () =>
      editor.controller.document.netlist!.terminals.map((item) => item.name);
    const kept = order();
    for (const [pins, why] of [
      [["Vout"], "Vout is not a Pin of this Cell"],
      [["clk", "CLK"], "CLK is named twice"],
    ] as const) {
      const refused = await editor.client.applyActions([
        { kind: "set-cell-pin-order", pins },
      ]);
      expect(refused.ok).toBe(false);
      expect(refused.message).toContain(why);
    }
    expect(order()).toEqual(kept);
  });

  it("orders a drawn Cell's supplies after its signals as the reference lists them (#2843)", async () => {
    const editor = await connected();
    await apply(editor, [
      ...["in", "out"].map((name, i) => ({
        kind: "place-component",
        symbol: "port",
        reference: name,
        position: { x: 100, y: 100 + i * 100 },
      })),
      {
        kind: "place-component",
        symbol: "vdd-port",
        reference: "vdd",
        position: { x: 400, y: -100 },
      },
      {
        kind: "place-component",
        symbol: "named-ground",
        reference: "gnd",
        position: { x: 400, y: 400 },
      },
      ...["R1", "R2", "R3"].map((name, i) =>
        place("resistor", name, 300 + i * 100),
      ),
    ]);
    await apply(editor, [
      { kind: "connect", from: pin("R1", "1"), to: cellPin(editor, "in") },
      { kind: "connect", from: pin("R1", "2"), to: cellPin(editor, "out") },
      { kind: "connect", from: pin("R2", "1"), to: cellPin(editor, "vdd") },
      { kind: "connect", from: pin("R2", "2"), to: pin("R1", "2") },
      { kind: "connect", from: pin("R3", "1"), to: pin("R1", "2") },
      { kind: "connect", from: pin("R3", "2"), to: cellPin(editor, "gnd") },
    ]);
    const reference = {
      text: ".subckt inv in out vdd gnd\nR1 in out 1k\nR2 vdd out 1k\nR3 out gnd 1k\n.ends inv",
      compare: { parameters: false },
    };
    const action = {
      kind: "set-cell-pin-order",
      pins: ["in", "out", "vdd", "gnd"],
    };
    expect(
      await compareExpectedNetlist(editor.client, "main", reference),
    ).toMatchObject({
      summary: "topology equal; 1 port-order difference",
      fixes: [{ action }],
    });
    const order = () =>
      editor.controller.document.netlist!.terminals.map((item) => item.name);
    const kept = order();
    const report = await editor.client.applyActions([action]);
    if (CAN_WRITE_AUTHORED_PIN_ORDER) {
      expect(report.ok, report.message).toBe(true);
      expect(order()).toEqual(["in", "out", "vdd", "gnd"]);
      expect(
        await compareExpectedNetlist(editor.client, "main", reference),
      ).toMatchObject({ summary: "equal", status: "equal" });
      // Supplies first again is the author's order too, and stays so.
      await apply(editor, [{ ...action, pins: ["vdd", "gnd", "in", "out"] }]);
      expect(editor.controller.document.netlist!.pinOrder).toBe("authored");
      expect(
        await compareExpectedNetlist(editor.client, "main", reference),
      ).toMatchObject({ counts: { "port-order": 1 } });
    } else {
      // Until the writer that saves the order is live, it is refused with
      // why, and changes nothing.
      expect(report.ok).toBe(false);
      expect(report.message).toContain("needs a newer Project writer");
      expect(order()).toEqual(kept);
      expect(editor.controller.document.netlist!.pinOrder).toBeUndefined();
    }
  });
});

it("opens a confirmed Gallery Branch with a fresh Project identity via MCP", async () => {
  const source = emptyAgentProject("OTA");
  const projectText = serializeProject(source);
  const opened: CircuitProject[] = [];
  const editor = await connected({
    projectHost: {
      fetch: async (input) =>
        Response.json(
          String(input).endsWith("/copy")
            ? { projectText, receipt: "private" }
            : { entry: { id: "ota", revisionId: "original" }, projectText },
        ),
    },
    openProjectInNewTab: async (project) => {
      opened.push(project);
      return true;
    },
  });
  const result = await editor.tool("gallery_circuits", {
    action: "open",
    galleryEntryId: "ota",
  });
  expect(result).toMatchObject({ ok: true });
  expect(opened).toHaveLength(1);
  expect(opened[0]!.id).not.toBe(source.id);
  expect(opened[0]!.name).toContain("branch");
});
