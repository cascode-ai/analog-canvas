import {
  dividerFolder,
  HostedSimulationService,
} from "./live-simulation.test-support";
import { copySharedTests, parseProject } from "@icm/project-protocol";
import ota from "../examples/five-transistor-ota-sky130.icproj.json";
import { callTool } from "../../../mcp-server/src/tools";
import { describe, expect, it, vi } from "vitest";

import type { GalleryPublicationRecord } from "../features/editor-shell/gallery-publish";
import { evaluateSubmissionGates } from "@icm/derived";
import { builtInSymbols, InMemorySymbolResolver } from "@icm/symbols";

import {
  adapterReadsPublishAdvice,
  adapterReadsTagResolutions,
  createAgentGalleryPublisher,
  publishAdviceOf,
  type AgentGalleryPublisherOptions,
  type AgentGalleryPublication,
} from "./agent-gallery-publish";
import {
  emptyAgentProject,
  liveAgentEditor,
} from "./live-agent-editor.test-support";

/** The Gallery's answers over the network; it keeps what it was sent. */
function galleryServer(status = 201) {
  const sent: { method: string; url: string; body: Record<string, unknown> }[] =
    [];
  const answer = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === "/api/auth/me")
      return Response.json({ user: { id: "seat-1" } });
    if (url.endsWith("/intent"))
      return Response.json({ key: crypto.randomUUID() });
    if (method === "GET")
      return url === "/api/gallery/entry-7?summary=1"
        ? Response.json({
            entry: {
              publicationFingerprint: "7".repeat(64),
              name: "Stored name",
              author: "Opus 5.5",
              description: "Stored description",
              tags: ["amplifier"],
              aiGenerated: true,
            },
            ownerUserId: "u1",
          })
        : new Response(null, { status: 404 });
    const body = JSON.parse(String(init?.body));
    sent.push({ method, url, body });
    return Response.json(
      {
        id: method === "POST" ? "entry-new" : "entry-7",
        previewRevision: "r1",
        // A take-over answers the entry's new owner and byline.
        ...(body.takeOver
          ? { ownerUserId: "seat-1", author: "Claude Opus 5.5" }
          : {}),
        // How the Gallery stored written tags (#2756).
        ...(Array.isArray(body.tags) && body.tags.includes("运放")
          ? {
              tagResolutions: [
                {
                  input: "运放",
                  tag: "operational amplifier",
                  resolution: "canonicalized",
                },
                { input: "", resolution: "dropped", reason: "empty" },
              ],
            }
          : {}),
      },
      { status: method === "POST" ? status : status === 201 ? 200 : status },
    );
  }) as typeof fetch;
  return { sent, fetch: answer };
}

function editorWith(
  server: ReturnType<typeof galleryServer>,
  shown = true,
  advice?: AgentGalleryPublisherOptions<AgentGalleryPublication>["advice"],
  confirmEffect: (message: string) => boolean = () => true,
  project = emptyAgentProject("Folded cascode"),
  readsTagResolutions = true,
) {
  const recorded: GalleryPublicationRecord[] = [];
  const editor = liveAgentEditor({
    project,
    projectHost: {
      publishToGallery: createAgentGalleryPublisher({
        confirmEffect,
        current: () =>
          shown
            ? {
                project: editor.controller.project,
                linked: null,
                cloudBinding: null,
              }
            : null,
        published: (outcome) => recorded.push(outcome),
        ...(advice ? { advice } : {}),
        readsTagResolutions: () => readsTagResolutions,
        fetch: server.fetch,
      }),
    },
  });
  return { ...editor, recorded };
}

const envelope = { apiVersion: "3.0" as const, requestId: "publish-1" };

describe("an Agent publishes to the Gallery (#1415)", () => {
  it("shares all saved Testbenches via MCP unless the caller limits the scope", async () => {
    const server = galleryServer();
    const project = copySharedTests(
      parseProject(JSON.stringify(ota)),
      "shared",
      "revision",
    );
    const { client } = editorWith(server, true, undefined, undefined, project);
    await client.connect("session-1.code");
    await client.projectResource({
      ...envelope,
      operation: "publish-gallery-entry",
      publicSimulation: true,
    });
    expect(
      parseProject(
        String(server.sent[0]?.body.projectText),
      ).simulationFolders.map((f) => f.name),
    ).toEqual(project.simulationFolders.map((f) => f.name));
    const tt = project.simulationFolders.find(
      (f) => f.name === "AC response (TT)",
    )!;
    await callTool(
      "gallery_circuits",
      {
        action: "publish",
        publicSimulation: true,
        simulationFolderIds: [tt.id],
      },
      { client },
    );
    expect(
      parseProject(
        String(server.sent[1]?.body.projectText),
      ).simulationFolders.map((f) => f.name),
    ).toEqual(["AC response (TT)"]);
  });
  it("confirms a dataset correction without making a community dedication", async () => {
    const server = galleryServer();
    const original = server.fetch;
    const prompts: string[] = [];
    const { client } = editorWith(
      {
        ...server,
        fetch: ((url, init) =>
          original(
            String(url).replace("ag-308", "entry-7"),
            init,
          )) as typeof fetch,
      },
      true,
      undefined,
      (message) => {
        prompts.push(message);
        return true;
      },
    );
    await client.connect("session-1.code");
    await client.projectResource({
      ...envelope,
      operation: "update-gallery-entry",
      galleryEntryId: "ag-308",
    });
    expect(prompts[0]).toContain("Save dataset fix");
    expect(prompts[0]).not.toContain("CC0");
    expect(server.sent).toHaveLength(1);
    expect(server.sent[0]!.body).not.toHaveProperty("dedication");
  });
  it("confirms only the compact result of this Agent's saved run", async () => {
    const server = galleryServer();
    const service = new HostedSimulationService();
    const project = emptyAgentProject("Divider");
    project.simulationFolders = [
      dividerFolder("op", "OP"),
      dividerFolder("other", "Other"),
    ];
    const prompts: string[] = [];
    const editor = liveAgentEditor({
      project,
      simulationService: service.fetch,
      projectHost: {
        publishToGallery: createAgentGalleryPublisher({
          current: () => ({
            project: editor.controller.project,
            linked: null,
            cloudBinding: null,
          }),
          published: () => {},
          confirmEffect: (message) => {
            prompts.push(message);
            return true;
          },
          latestAuthorReport: async () =>
            editor.simulationHost?.latestAuthorReport(),
          fetch: server.fetch,
        }),
      },
    });
    try {
      const { client } = editor;
      await client.connect("session-1.code");
      const simulate = async (request: unknown) =>
        JSON.parse(
          (await callTool("simulation", { request }, { client })).content[0]!
            .text!,
        );
      const { prepared } = await simulate({
        operation: "prepare",
        source: {
          kind: "project-folder",
          folderId: "op",
          expectedStructureRevision:
            editor.controller.project.structureRevision,
        },
      });
      const { run } = await simulate({
        operation: "start",
        preparedId: prepared.id,
        digest: prepared.digest,
      });
      await vi.waitFor(async () =>
        expect(
          await simulate({ operation: "read", runId: run.id }),
        ).toMatchObject({ run: { state: "finished" } }),
      );
      const omitted = await callTool(
        "gallery_circuits",
        {
          action: "publish",
          name: "Divider",
          publicSimulation: true,
          shareLatestRun: true,
          simulationFolderIds: ["other"],
        },
        { client },
      );
      expect(JSON.parse(omitted.content[0]!.text!)).toMatchObject({
        ok: false,
        error: { code: "INVALID_SELECTION" },
      });
      expect(server.sent).toHaveLength(0);
      const reply = await callTool(
        "gallery_circuits",
        {
          action: "publish",
          name: "Divider",
          publicSimulation: true,
        },
        { client },
      );
      expect(
        JSON.parse(reply.content[0]!.text!),
        reply.content[0]!.text!,
      ).toMatchObject({ ok: true });
      expect(prompts.join(" ")).toContain("authorReport");
      expect(server.sent[0]!.body.authorReport).toMatchObject({
        folderId: "op",
        folder: { execution: { inputDigest: prepared.digest } },
      });
      expect(JSON.stringify(server.sent[0]!.body.authorReport)).not.toContain(
        "rawfile",
      );
      for (const scope of [
        { shareLatestRun: false },
        { simulationFolderIds: ["op"] },
      ]) {
        const result = await callTool(
          "gallery_circuits",
          {
            action: "publish",
            name: "Files",
            publicSimulation: true,
            ...scope,
          },
          { client },
        );
        expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
          ok: true,
        });
        expect(prompts.at(-1)).not.toContain("authorReport");
        expect(server.sent.at(-1)!.body).not.toHaveProperty("authorReport");
      }
    } finally {
      await editor.simulationHost?.clear();
    }
  });
  it("refuses sharing a run outside the Agent session", async () => {
    const server = galleryServer();
    const testProject = emptyAgentProject("No run");
    testProject.simulationFolders = [dividerFolder("op", "OP")];
    const { client } = editorWith(
      server,
      true,
      undefined,
      undefined,
      testProject,
    );
    await client.connect("session-1.code");
    const result = await callTool(
      "gallery_circuits",
      {
        action: "publish",
        name: "Test",
        publicSimulation: true,
        shareLatestRun: true,
        simulationFolderIds: ["op"],
      },
      { client },
    );
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
      ok: false,
      error: { code: "RUN_UNAVAILABLE" },
    });
    expect(server.sent).toHaveLength(0);
  });
  it("rejects trial terms before invoking the live publisher", async () => {
    const publish = createAgentGalleryPublisher({
      current: () => null,
      published: () => {
        throw new Error("unexpected write");
      },
    });
    const input = {
      ...envelope,
      operation: "publish-gallery-entry" as const,
      name: "Test",
      receipt: "trial",
    };
    expect(await publish(input)).toMatchObject({
      ok: false,
      error: { code: "publication-terms-inactive" },
    });
  });
  it("cannot turn a grant into creation or takeover by switching clients", async () => {
    const server = galleryServer();
    const prompts: string[] = [];
    const { client } = editorWith(server, true, undefined, (message) => {
      prompts.push(message);
      return false;
    });
    await client.connect("session-1.code");
    const result = await callTool(
      "gallery_circuits",
      { action: "publish", name: "Test" },
      { client },
    );
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
      ok: false,
      error: { code: "USER_INTENT_REQUIRED" },
    });
    expect(
      await client.projectResource({
        ...envelope,
        operation: "update-gallery-entry",
        galleryEntryId: "entry-7",
        takeOver: true,
      }),
    ).toMatchObject({ ok: false, error: { code: "USER_INTENT_REQUIRED" } });
    expect(prompts[0]).toContain("public");
    expect(prompts[0]).toContain("CC0 1.0");
    expect(prompts[1]).toContain("take over");
    for (const field of [
      "seat-1",
      "entry-7",
      "publicationFingerprint",
      "7",
      "project-1",
      "publicSimulation",
    ])
      expect(prompts[1]).toContain(field);
    expect(server.sent).toEqual([]);
  });

  it("publishes the shown working copy as a new entry, marked AI", async () => {
    const server = galleryServer();
    const { client, recorded } = editorWith(server);
    await client.connect("session-1.code");

    const result = await client.projectResource({
      ...envelope,
      operation: "publish-gallery-entry",
      description: "Two stages",
      publicSimulation: false,
      tags: ["amplifier"],
    });

    expect(result).toMatchObject({
      ok: true,
      galleryEntryId: "entry-new",
      url: "/g/entry-new",
      previewRevision: "r1",
    });
    expect(server.sent).toEqual([
      {
        method: "POST",
        url: "/api/gallery/submissions/commit",
        body: expect.objectContaining({
          name: "Folded cascode",
          description: "Two stages",
          publicSimulation: false,
          tags: ["amplifier"],
          aiGenerated: true,
        }),
      },
    ]);
    expect(recorded).toEqual([
      expect.objectContaining({
        id: "entry-new",
        aiGenerated: true,
        updated: false,
      }),
    ]);
  });

  it("sends the Project under the entry's name, not its working name (#2429)", async () => {
    const server = galleryServer();
    const { client } = editorWith(server);
    await client.connect("session-1.code");
    const result = await client.projectResource({
      ...envelope,
      operation: "publish-gallery-entry",
      name: "Two-stage OTA",
    });
    expect(result).toMatchObject({ ok: true });
    const sent = server.sent[0]!.body;
    expect(sent.name).toBe("Two-stage OTA");
    expect(JSON.parse(String(sent.projectText)).name).toBe("Two-stage OTA");
  });

  it("updates an entry keeping the fields it does not name, marked AI", async () => {
    const server = galleryServer();
    const { client, recorded } = editorWith(server);
    await client.connect("session-1.code");

    expect(
      await client.projectResource({
        ...envelope,
        operation: "update-gallery-entry",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "NO_LINKED_GALLERY_ENTRY", recovery: "fix-input" },
    });
    expect(
      await client.projectResource({
        ...envelope,
        requestId: "update-1",
        operation: "update-gallery-entry",
        galleryEntryId: "entry-7",
        name: "Renamed",
      }),
    ).toMatchObject({ ok: true, galleryEntryId: "entry-7" });

    const [put] = server.sent;
    expect(put).toMatchObject({ method: "PUT", url: "/api/gallery/entry-7" });
    expect(put!.body).toMatchObject({
      name: "Renamed",
      description: "Stored description",
      tags: ["amplifier"],
      aiGenerated: true,
    });
    expect(recorded).toEqual([
      expect.objectContaining({
        aiGenerated: true,
        updated: true,
        ownerUserId: "u1",
        author: "Opus 5.5",
      }),
    ]);
  });

  it("takes another AI account's entry over when asked, and records its new owner (#1499)", async () => {
    const server = galleryServer();
    const { client, recorded } = editorWith(server);
    await client.connect("session-1.code");
    expect(
      await client.projectResource({
        ...envelope,
        operation: "update-gallery-entry",
        galleryEntryId: "entry-7",
        takeOver: true,
      }),
    ).toMatchObject({ ok: true, galleryEntryId: "entry-7" });
    expect(server.sent[0]!.body).toMatchObject({ takeOver: true });
    expect(recorded).toEqual([
      expect.objectContaining({
        updated: true,
        ownerUserId: "seat-1",
        author: "Claude Opus 5.5",
      }),
    ]);
  });

  it("says what to do when signed out or when the tab is not shown", async () => {
    const signedOut = editorWith(galleryServer(401));
    await signedOut.client.connect("session-1.code");
    expect(
      await signedOut.client.projectResource({
        ...envelope,
        operation: "publish-gallery-entry",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "SIGN_IN_REQUIRED", recovery: "sign-in" },
    });
    // An update reads the entry first, and says the same when signed out.
    const reader = editorWith({
      sent: [],
      fetch: (async () =>
        Response.json(
          { error: "unauthorized" },
          { status: 401 },
        )) as typeof fetch,
    });
    await reader.client.connect("session-1.code");
    expect(
      await reader.client.projectResource({
        ...envelope,
        operation: "update-gallery-entry",
        galleryEntryId: "entry-7",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "SIGN_IN_REQUIRED", recovery: "sign-in" },
    });
    expect(signedOut.recorded).toEqual([]);

    const hidden = editorWith(galleryServer(), false);
    await hidden.client.connect("session-1.code");
    expect(
      await hidden.client.projectResource({
        ...envelope,
        operation: "publish-gallery-entry",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "WORKSPACE_NOT_SHOWN", recovery: "fix-input" },
    });
  });

  it("renames an entry with no working copy open (#2429)", async () => {
    const server = galleryServer();
    const { client } = editorWith(server, false);
    await client.connect("session-1.code");
    const result = await client.projectResource({
      ...envelope,
      operation: "update-gallery-entry",
      galleryEntryId: "entry-7",
      name: "Sensor core",
    });
    expect(result).toMatchObject({ ok: true, galleryEntryId: "entry-7" });
    expect(server.sent).toEqual([
      {
        method: "PATCH",
        url: "/api/gallery/entry-7",
        body: {
          dedication: expect.objectContaining({
            scope: ["details"],
            license: "CC0-1.0",
            target: "entry-7",
          }),
          name: "Sensor core",
          description: "Stored description",
          expectedAccountId: "seat-1",
          expectedPublicationFingerprint: "7".repeat(64),
        },
      },
    ]);
  });
});

describe("an Agent's publish answers the Publish dialog's advice (#2619)", () => {
  const resolver = new InMemorySymbolResolver(builtInSymbols);

  it("adds the advice for an adapter that reads it, and publishes all the same", async () => {
    const server = galleryServer();
    const { client } = editorWith(server, true, (state) =>
      publishAdviceOf(evaluateSubmissionGates(state.project, resolver)),
    );
    await client.connect("session-1.code");
    const result = await client.projectResource({
      ...envelope,
      operation: "publish-gallery-entry",
    });
    // An empty drawing: Publish advises, never refuses.
    expect(result).toMatchObject({
      ok: true,
      galleryEntryId: "entry-new",
      advice: [expect.objectContaining({ code: "empty-project", count: 1 })],
    });
    expect(server.sent).toHaveLength(1);
  });

  it("leaves advice out for an older adapter", async () => {
    const server = galleryServer();
    const { client } = editorWith(server, true, () => null);
    await client.connect("session-1.code");
    const result = await client.projectResource({
      ...envelope,
      operation: "publish-gallery-entry",
    });
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty("advice");
  });

  it("sends advice only to MCP 0.17.128 and later", () => {
    expect(
      [
        null,
        "",
        "0.17.127",
        "0.16.999",
        "0.17.128",
        "0.17.130",
        "0.18.0",
        "1.0.0",
      ].map(adapterReadsPublishAdvice),
    ).toEqual([false, false, false, false, true, true, true, true]);
  });
});

describe("an Agent's publish reports how the Gallery stored its tags (#2756)", () => {
  const publish = async (readsTagResolutions: boolean) => {
    const server = galleryServer();
    const editor = editorWith(
      server,
      true,
      undefined,
      () => true,
      emptyAgentProject("Folded cascode"),
      readsTagResolutions,
    );
    await editor.client.connect("session-1.code");
    const result = await editor.client.projectResource({
      ...envelope,
      operation: "publish-gallery-entry",
      tags: ["运放", ""],
    });
    return { result, recorded: editor.recorded, server };
  };

  it("sends any tag as written, reports each resolution and records the stored tags", async () => {
    const { result, recorded, server } = await publish(true);
    expect(server.sent[0]?.body.tags).toEqual(["运放", ""]);
    expect(result).toMatchObject({
      ok: true,
      tagResolutions: [
        {
          input: "运放",
          tag: "operational amplifier",
          resolution: "canonicalized",
        },
        { input: "", resolution: "dropped", reason: "empty" },
      ],
    });
    expect(recorded[0]?.tags).toEqual(["operational amplifier"]);
  });

  it("leaves the resolutions out for an older adapter", async () => {
    const { result, recorded } = await publish(false);
    expect(result).toMatchObject({ ok: true });
    expect(result).not.toHaveProperty("tagResolutions");
    expect(recorded[0]?.tags).toEqual(["operational amplifier"]);
  });

  it("sends resolutions only to MCP 0.17.174 and later", () => {
    expect(
      [null, "0.17.173", "0.17.174", "0.18.0"].map(adapterReadsTagResolutions),
    ).toEqual([false, false, true, true]);
  });
});
