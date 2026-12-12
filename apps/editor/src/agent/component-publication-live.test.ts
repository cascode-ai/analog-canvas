import {
  publicationRequest,
  rememberPublication,
} from "../features/user-components/component-publication-journal";
import { callTool } from "../../../mcp-server/src/tools";
import { describe, expect, it } from "vitest";
import { liveAgentEditor } from "./live-agent-editor.test-support";
import {
  AGENT_API_VERSION,
  AgentProjectResourceRequestSchema,
  AgentProjectResourceResponseSchema,
} from "@icm/agent-adapter";
import {
  componentLibraryHarness,
  nativePackage,
} from "../../../../worker/component-library.test-support";
import { createCircuitComponentPackageProject } from "@icm/edit-engine";
import { serializeProject, parseProject } from "@icm/project-protocol";
import {
  captureProjectCopy,
  planProjectCopyPlacement,
} from "../features/clipboard/project-copy";
import { createEmptyProject } from "@icm/model";
import { EditorDocumentController } from "../document/document-controller";
import type { CircuitProject } from "@icm/model";
import { externalSubcircuitSymbolId } from "@icm/symbols";

function publicationEditor(
  project: CircuitProject,
  library = componentLibraryHarness(),
  confirmEffect: (message: string) => boolean = () => true,
  account = () => "alice",
) {
  return liveAgentEditor({
    project,
    projectHost: {
      confirmEffect,
      fetch: async (input, init) => {
        if (input === "/api/auth/me")
          return Response.json({ user: { id: account(), isAdmin: false } });
        const url = new URL(String(input), "https://components.test");
        return library(
          init?.method ?? "GET",
          url.pathname.slice("/api/components".length) + url.search,
          init?.body ? JSON.parse(String(init.body)) : undefined,
          "alice",
        );
      },
    },
  });
}

describe("publication through a live Editor", () => {
  it("requires consent to the resolved public destination even for legacy publish", async () => {
    const packaged = nativePackage();
    const prompts: string[] = [];
    const library = componentLibraryHarness();
    const { client, controller } = publicationEditor(
      createCircuitComponentPackageProject(packaged, "guard"),
      library,
      (message) => {
        prompts.push(message);
        return false;
      },
    );
    await client.connect("session-1.code");
    const request = {
      action: "publish",
      componentId: "refused-entry",
      idempotencyKey: "legacy-refused",
      projectId: controller.project.id,
      expectedStructureRevision: controller.project.structureRevision,
      selection: {
        kind: "circuit",
        definitionId: packaged.circuit.externalDefinition.id,
        symbolId: packaged.definition.symbol.id,
        sourceRevision: 1,
      },
    };
    const current = await callTool("user_components", { request }, { client });
    expect(JSON.parse(current.content[0]!.text!)).toMatchObject({
      ok: false,
      error: { code: "VISIBILITY_REQUIRED" },
    });
    expect(prompts).toHaveLength(0);
    const response = await client.projectResource(
      AgentProjectResourceRequestSchema.parse({
        apiVersion: "3.0",
        requestId: "old",
        operation: "components",
        request,
      }),
    );
    expect(response).toMatchObject({
      ok: false,
      error: { code: "USER_INTENT_REQUIRED" },
    });
    expect(prompts).toHaveLength(1);
    for (const value of ["alice", "refused", "public", "create"])
      expect(prompts[0]).toContain(value);
    expect((await library("GET", "/refused-entry")).status).toBe(404);
  });

  it.each(["account", "payload", "visibility"])(
    "rejects a changed %s after publication approval",
    async (change) => {
      const packaged = nativePackage();
      const library = componentLibraryHarness();
      let user = "alice";
      const idempotencyKey = "switch-" + change;
      const componentId = "switch-component-" + change;
      const { client, controller } = publicationEditor(
        createCircuitComponentPackageProject(packaged, "account-switch"),
        library,
        () => {
          if (change === "account") user = "bob";
          else {
            const other = structuredClone(packaged);
            if (change === "payload")
              other.definition.symbol.viewBox.width += 10;
            void rememberPublication({
              version: 1,
              accountId: user,
              componentId,
              revision: 0,
              idempotencyKey,
              payload: other,
              pending: true,
              visibility: change === "visibility" ? "public" : "private",
            });
          }
          return true;
        },
        () => user,
      );
      await client.connect("session-1.code");
      const result = await client.projectResource(
        AgentProjectResourceRequestSchema.parse({
          apiVersion: AGENT_API_VERSION,
          operation: "components",
          requestId: "account-switch",
          request: {
            action: "publish",
            componentId,
            idempotencyKey,
            visibility: "private",
            projectId: controller.project.id,
            expectedStructureRevision: controller.project.structureRevision,
            selection: {
              kind: "circuit",
              definitionId: packaged.circuit.externalDefinition.id,
              symbolId: packaged.definition.symbol.id,
              sourceRevision: 1,
            },
          },
        }),
      );
      expect(await publicationRequest("bob", idempotencyKey)).toBeUndefined();
      expect(result.ok).toBe(false);
      expect((await library("GET", "/" + componentId)).status).toBe(404);
    },
  );

  it("shares identity decisions, exact duplicate diagnostics, unchanged updates and captured provenance", async () => {
    const packaged = nativePackage();
    const prompts: string[] = [];
    const { client, controller } = publicationEditor(
      createCircuitComponentPackageProject(packaged, "live-publication"),
      componentLibraryHarness(),
      (message) => {
        prompts.push(message);
        return true;
      },
    );
    const selection = {
      kind: "circuit",
      definitionId: packaged.circuit.externalDefinition.id,
      symbolId: packaged.definition.symbol.id,
      sourceRevision: 1,
    };
    await client.connect("session-1.code");
    await client.snapshot();
    const call = async (request: unknown) =>
      AgentProjectResourceResponseSchema.parse(
        await client.projectResource(
          AgentProjectResourceRequestSchema.parse({
            apiVersion: AGENT_API_VERSION,
            operation: "components",
            requestId: crypto.randomUUID(),
            request,
          }),
        ),
      );
    const published = await call({
      action: "publish",
      componentId: "live-publication-one",
      idempotencyKey: "live-one",
      publicationVersion: 1,
      projectId: controller.project.id,
      expectedStructureRevision: controller.project.structureRevision,
      selection,
    });
    expect(published).toMatchObject({
      ok: true,
      result: {
        publication: { outcome: "created", association: "associated" },
      },
    });
    await call({
      action: "publish",
      componentId: "live-publication-one",
      idempotencyKey: "live-one",
      publicationVersion: 1,
      projectId: controller.project.id,
      expectedStructureRevision: controller.project.structureRevision,
      selection: { ...selection, symbolId: "other-symbol" },
    });
    expect(prompts[1]).toContain("saved publication request");
    expect(prompts[1]).not.toContain("other-symbol");
    const digest = prompts[0]?.match(/[0-9a-f]{64}/u)?.[0];
    expect(digest).toBeDefined();
    expect(prompts[1]).toContain(digest);
    const origin = controller.project.componentDefinitions![0]!.libraryOrigin;
    expect(origin).toMatchObject({
      componentId: "live-publication-one",
      revision: 1,
      authorId: "alice",
    });
    expect((await client.snapshot()).snapshot.project.structureRevision).toBe(
      controller.project.structureRevision,
    );
    expect(
      await call({
        action: "inspect",
        projectId: controller.project.id,
        expectedStructureRevision: controller.project.structureRevision,
        selection,
      }),
    ).toMatchObject({
      ok: true,
      result: {
        destination: {
          kind: "update",
          componentId: "live-publication-one",
          expectedLibraryRevision: 1,
        },
        stale: false,
      },
    });
    expect(
      await call({
        action: "publish",
        componentId: "live-publication-duplicate",
        idempotencyKey: "live-duplicate",
        publicationVersion: 1,
        projectId: controller.project.id,
        expectedStructureRevision: controller.project.structureRevision,
        selection,
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: "COMPONENT_ALREADY_PUBLISHED",
        component: { id: "live-publication-one", revision: 1 },
      },
    });
    expect(
      await call({
        action: "update",
        componentId: "live-publication-one",
        expectedLibraryRevision: 1,
        idempotencyKey: "live-unchanged",
        publicationVersion: 1,
        projectId: controller.project.id,
        expectedStructureRevision: controller.project.structureRevision,
        selection,
      }),
    ).toMatchObject({
      ok: true,
      result: { entry: { revision: 1 }, publication: { outcome: "unchanged" } },
    });
    const inserted = await call({
      action: "insert",
      componentId: "live-publication-one",
      expectedLibraryRevision: 1,
      projectId: controller.project.id,
      targetDocumentId: controller.document.id,
      expectedStructureRevision: controller.project.structureRevision,
      expectedRevision: controller.document.revision,
      position: { x: 100, y: 100 },
    });
    expect(inserted).toMatchObject({ ok: true });
    const reloaded = parseProject(serializeProject(controller.project));
    const capture = captureProjectCopy(reloaded, reloaded.documents[0]!, {
      instanceIds: [reloaded.documents[0]!.instances[0]!.id],
      draftingIds: [],
      routeIds: [],
      junctionIds: [],
      annotationIds: [],
    });
    if (!capture) throw Error("Copy capture failed");
    const destination = new EditorDocumentController(
      createEmptyProject("copy-target", "Copy"),
    );
    const planned = planProjectCopyPlacement(
      destination.project,
      destination.document,
      capture,
      { x: 200, y: 100 },
      1,
    );
    const result = destination.dispatchProjectTransaction({
      transactionId: "copy-origin",
      projectId: destination.project.id,
      expectedStructureRevision: destination.project.structureRevision,
      actor: { kind: "human", id: "test" },
      edits: planned.edits,
    });
    expect(result.ok).toBe(true);
    expect(
      destination.project.componentDefinitions!.find(
        (definition) => definition.libraryOrigin,
      )?.libraryOrigin,
    ).toEqual(origin);
    const beforeUndo = destination.project;
    expect(destination.transact([{ kind: "undo" }]).ok).toBe(true);
    expect(destination.document.instances).toHaveLength(0);
    expect(destination.transact([{ kind: "redo" }]).ok).toBe(true);
    expect(destination.project.componentDefinitions).toEqual(
      beforeUndo.componentDefinitions,
    );
  });
  it("associates and inspects automatic native artwork while keeping legacy snapshots free of publication metadata", async () => {
    const project = createCircuitComponentPackageProject(
      nativePackage(),
      "automatic-native",
    );
    const owner = project.externalSubcircuitDefinitions[0]!;
    delete owner.symbolId;
    project.componentDefinitions = [];
    const { client, controller } = publicationEditor(project);
    await client.connect("session-1.code");
    const selection = {
      kind: "circuit" as const,
      definitionId: owner.id,
      symbolId: externalSubcircuitSymbolId(owner.id),
      sourceRevision: 1,
    };
    const call = (action: Record<string, unknown>) =>
      client.projectResource(
        AgentProjectResourceRequestSchema.parse({
          apiVersion: AGENT_API_VERSION,
          requestId: crypto.randomUUID(),
          operation: "components",
          request: {
            ...action,
            projectId: controller.project.id,
            expectedStructureRevision: controller.project.structureRevision,
            selection,
          },
        }),
      );
    expect(
      await call({
        action: "publish",
        componentId: "automatic-native-publication",
        idempotencyKey: "automatic-native-request",
        publicationVersion: 1,
      }),
    ).toMatchObject({
      ok: true,
      result: {
        publication: { outcome: "created", association: "associated" },
      },
    });
    expect(await call({ action: "inspect" })).toMatchObject({
      ok: true,
      result: {
        origin: { componentId: "automatic-native-publication" },
        destination: { kind: "update", expectedLibraryRevision: 1 },
      },
    });
    const snapshot = await client.snapshot();
    expect(
      snapshot.snapshot.project.externalSubcircuitDefinitions![0],
    ).not.toHaveProperty("libraryOrigin");
    expect(
      parseProject(serializeProject(controller.project))
        .externalSubcircuitDefinitions[0]!.libraryOrigin?.componentId,
    ).toBe("automatic-native-publication");
  });

  it("saves privately, versions a name the author already uses, and keeps old publishes public", async () => {
    const library = componentLibraryHarness();
    const variant = (width: number) => {
      const packaged = nativePackage();
      packaged.definition.symbol.viewBox.width += width;
      return packaged;
    };
    const editor = async (width: number) => {
      const packaged = variant(width);
      const { client, controller } = publicationEditor(
        createCircuitComponentPackageProject(packaged, `variant-${width}`),
        library,
      );
      await client.connect("session-1.code");
      await client.snapshot();
      const call = async (request: Record<string, unknown>) =>
        AgentProjectResourceResponseSchema.parse(
          await client.projectResource(
            AgentProjectResourceRequestSchema.parse({
              apiVersion: AGENT_API_VERSION,
              operation: "components",
              requestId: crypto.randomUUID(),
              request,
            }),
          ),
        );
      const publish = (request: Record<string, unknown>) =>
        call({
          action: "publish",
          publicationVersion: 1,
          projectId: controller.project.id,
          expectedStructureRevision: controller.project.structureRevision,
          selection: {
            kind: "circuit",
            definitionId: packaged.circuit.externalDefinition.id,
            symbolId: packaged.definition.symbol.id,
            sourceRevision: 1,
          },
          ...request,
        });
      return { call, publish };
    };
    const first = await editor(0);
    expect(
      await first.publish({
        componentId: "private-component",
        idempotencyKey: "private-one",
        visibility: "private",
      }),
    ).toMatchObject({
      ok: true,
      result: {
        entry: { id: "private-component", revision: 1, status: "private" },
        publication: { outcome: "created" },
      },
    });
    // An older call without visibility never versions a private record.
    const legacy = await (
      await editor(3)
    ).publish({ componentId: "legacy-component", idempotencyKey: "legacy" });
    expect(legacy).toMatchObject({
      ok: true,
      result: { entry: { id: "legacy-component", status: "shared" } },
    });
    const second = await editor(1);
    expect(
      await second.publish({
        componentId: "would-be-new",
        idempotencyKey: "private-two",
        visibility: "private",
      }),
    ).toMatchObject({
      ok: true,
      result: {
        entry: { id: "legacy-component", revision: 2, status: "shared" },
        publication: { outcome: "updated" },
      },
    });
    expect(
      await second.publish({
        componentId: "separate-component",
        idempotencyKey: "separate",
        visibility: "private",
        onSameName: "new",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "COMPONENT_ALREADY_PUBLISHED" },
    });
    expect(
      await first.call({ action: "versions", componentId: "legacy-component" }),
    ).toMatchObject({
      ok: true,
      result: { revision: 2, versions: [{ revision: 1 }] },
    });
    expect(
      await first.call({
        action: "make-public",
        componentId: "private-component",
        expectedLibraryRevision: 1,
      }),
    ).toMatchObject({
      ok: true,
      result: { entry: { status: "shared", revision: 2 }, outcome: "changed" },
    });
    const browsed = await first.call({
      action: "browse",
      includePrivate: true,
      catalog: { version: 1, type: "all", order: "newest" },
    });
    expect(browsed).toMatchObject({ ok: true, result: { action: "browse" } });
    const { entries } = (browsed as { result: { entries: { id: string }[] } })
      .result;
    expect(entries.map((entry) => entry.id).sort()).toEqual([
      "legacy-component",
      "private-component",
    ]);
  });
});
