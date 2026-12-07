// The edits the editor reports to the relay for Agent edit statistics
// (#2793): which requests changed a Project, and which Project. The relay is
// the in-process double; counting is accepted in the Worker test.
import { describe, expect, it } from "vitest";
import {
  AGENT_API_VERSION,
  AgentProjectResourceRequestSchema,
  base64EncodeBytes,
} from "@icm/agent-adapter";
import { sha256Hex } from "@icm/derived";
import { createCircuitComponentPackageProject } from "@icm/edit-engine";
import { createEmptyProject, type CircuitProject } from "@icm/model";
import { serializeProject } from "@icm/project-protocol";
import {
  componentLibraryHarness,
  nativePackage,
} from "../../../../worker/component-library.test-support";
import { liveAgentEditor } from "./live-agent-editor.test-support";

const place = (symbol: string, reference: string, x: number) => ({
  kind: "place-component",
  symbol,
  reference,
  position: { x, y: 100 },
});

/** A Project whose top Cell holds one resistor. */
function resistorProject(id: string): CircuitProject {
  const project = createEmptyProject(id, "Source");
  project.documents[0]!.instances.push({
    id: "r",
    reference: "R1",
    symbolId: "resistor",
    placement: { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
    netlist: { parameters: { value: "1k" } },
  });
  return project;
}

/** The Gallery service's answer for one entry, over the network. */
function galleryEntry(id: string, project: CircuitProject) {
  return (async (input: RequestInfo | URL) =>
    String(input) === `/api/gallery/${id}`
      ? Response.json({
          entry: { id, name: project.name },
          projectText: serializeProject(project),
        })
      : new Response(null, { status: 404 })) as typeof fetch;
}

async function connected(options: Parameters<typeof liveAgentEditor>[0] = {}) {
  const editor = liveAgentEditor(options);
  await editor.client.connect("session-1.code");
  return editor;
}

describe("the edits the editor reports to the relay (#2793)", () => {
  it("reports a transact that changed the drawing, and nothing for a read, a dry run or a refusal", async () => {
    const { client, edits, controller } = await connected();
    await client.snapshot("main");
    expect(
      await client.applyActions([place("resistor", "R1", 100)], {
        dryRunOnly: true,
      }),
    ).toMatchObject({ ok: true });
    expect(edits).toEqual([]);
    const placed = await client.applyActions([
      place("resistor", "R1", 100),
      place("resistor", "R2", 200),
    ]);
    expect(placed).toMatchObject({ ok: true });
    // One request placing two parts is one edit.
    expect(edits).toEqual([
      { requestId: expect.any(String), projectId: "project-1" },
    ]);
    const refused = await client.advancedTransact(
      [{ kind: "remove_instance", instanceId: "missing" }],
      { documentId: controller.document.id },
    );
    expect(refused.ok).toBe(false);
    expect(edits).toHaveLength(1);
  });

  it("reports nothing for a transact that changed nothing", async () => {
    const { client, edits, controller } = await connected({
      project: resistorProject("project-1"),
    });
    await client.snapshot(controller.document.id);
    const unchanged = await client.advancedTransact([{ kind: "noop" }], {
      documentId: controller.document.id,
    });
    expect(unchanged, JSON.stringify(unchanged)).toMatchObject({ ok: true });
    expect(edits).toEqual([]);
  });

  it("reports Project code that changed the Project, not code that changed nothing", async () => {
    const { client, edits } = await connected();
    const read = await client.projectResource({
      apiVersion: "3.0",
      requestId: "read-code",
      operation: "read-project-code",
    });
    if (!read.ok || read.operation !== "read-project-code")
      throw new Error(JSON.stringify(read));
    expect(
      await client.projectResource({
        apiVersion: "3.0",
        requestId: "same-code",
        operation: "replace-project-code",
        expectedStructureRevision: read.structureRevision,
        projectCode: read.projectCode,
      }),
    ).toMatchObject({ ok: true, applied: false });
    expect(edits).toEqual([]);
    const code = JSON.parse(read.projectCode);
    code.documents[0].name = "Bias";
    expect(
      await client.projectResource({
        apiVersion: "3.0",
        requestId: "new-code",
        operation: "replace-project-code",
        expectedStructureRevision: read.structureRevision,
        projectCode: JSON.stringify(code),
      }),
    ).toMatchObject({ ok: true, applied: true });
    expect(edits).toEqual([{ requestId: "new-code", projectId: "project-1" }]);
  });

  it("reports a Gallery drawing inserted into the Project", async () => {
    const { client, edits, controller } = await connected({
      projectHost: { fetch: galleryEntry("g1", resistorProject("gallery-1")) },
    });
    expect(
      await client.projectResource({
        apiVersion: "3.0",
        requestId: "insert",
        operation: "insert-gallery-entry",
        galleryEntryId: "g1",
        targetDocumentId: "main",
        expectedRevision: controller.document.revision,
        expectedStructureRevision: controller.project.structureRevision,
        position: { x: 300, y: 200 },
      }),
    ).toMatchObject({ ok: true });
    expect(edits).toEqual([{ requestId: "insert", projectId: "project-1" }]);
  });

  it("reports a Cell imported from a Cloud Project, not one already imported", async () => {
    const source = resistorProject("cloud-1");
    const { client, edits, controller } = await connected({
      projectHost: {
        loadProject: async () => ({ ok: true, project: source }),
      },
    });
    const importCell = (requestId: string) =>
      client.projectResource({
        apiVersion: "3.0",
        requestId,
        operation: "import-cell",
        cloudProjectId: "cloud-1",
        sourceDocumentId: source.topDocumentId,
        expectedStructureRevision: controller.project.structureRevision,
      });
    expect(await importCell("first")).toMatchObject({
      ok: true,
      status: "imported",
    });
    expect(await importCell("again")).toMatchObject({
      ok: true,
      status: "already-imported",
    });
    expect(edits).toEqual([{ requestId: "first", projectId: "project-1" }]);
  });

  it("reports a library component placed in the drawing, not its publication", async () => {
    const packaged = nativePackage();
    const library = componentLibraryHarness();
    const { client, edits, controller } = await connected({
      project: createCircuitComponentPackageProject(packaged, "packaged"),
      projectHost: {
        fetch: async (input, init) => {
          if (input === "/api/auth/me")
            return Response.json({ user: { id: "alice", isAdmin: false } });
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
    const components = (requestId: string, request: unknown) =>
      client.projectResource(
        AgentProjectResourceRequestSchema.parse({
          apiVersion: AGENT_API_VERSION,
          operation: "components",
          requestId,
          request,
        }),
      );
    expect(
      await components("publish", {
        action: "publish",
        componentId: "packaged-one",
        idempotencyKey: "packaged-one",
        publicationVersion: 1,
        projectId: controller.project.id,
        expectedStructureRevision: controller.project.structureRevision,
        selection: {
          kind: "circuit",
          definitionId: packaged.circuit.externalDefinition.id,
          symbolId: packaged.definition.symbol.id,
          sourceRevision: 1,
        },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await components("insert", {
        action: "insert",
        componentId: "packaged-one",
        expectedLibraryRevision: 1,
        projectId: controller.project.id,
        targetDocumentId: controller.document.id,
        expectedStructureRevision: controller.project.structureRevision,
        expectedRevision: controller.document.revision,
        position: { x: 100, y: 100 },
      }),
    ).toMatchObject({ ok: true });
    expect(edits).toEqual([
      { requestId: "insert", projectId: controller.project.id },
    ]);
  });

  it("reports a staged Cell imported into the Project", async () => {
    const { client, edits, controller } = await connected();
    const source = resistorProject("source");
    const importStaged = async (requestId: string) => {
      const text = serializeProject(source);
      const bytes = new TextEncoder().encode(text);
      const staged = await client.fileResource({
        apiVersion: "3.0",
        requestId: `stage-${requestId}`,
        operation: "stage",
        kind: "project",
        files: [
          {
            name: "source.icproj.json",
            mediaType: "application/json",
            encoding: "base64",
            data: base64EncodeBytes(bytes),
            byteLength: bytes.byteLength,
            sha256: sha256Hex(text),
          },
        ],
      });
      if (!staged.ok || staged.operation !== "stage")
        throw new Error(JSON.stringify(staged));
      return client.fileResource({
        apiVersion: "3.0",
        requestId,
        operation: "import-cell",
        candidateId: staged.candidate.candidateId,
        sourceDocumentId: source.topDocumentId,
        targetDocumentId: "main",
        mode: "replace-body",
        expectedStructureRevision: controller.project.structureRevision,
        expectedRevision: controller.document.revision,
      });
    };
    expect(await importStaged("import")).toMatchObject({ ok: true });
    expect(edits).toEqual([{ requestId: "import", projectId: "project-1" }]);
  });
});
