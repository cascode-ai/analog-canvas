import { describe, expect, it, vi } from "vitest";
import { transportFailure } from "../../../../packages/agent-client/src/errors";
import { AgentSimulationResourceRequestSchema } from "@icm/agent-adapter";
import { liveAgentEditor } from "./live-agent-editor.test-support";

describe("live editor capability announcement", () => {
  it("announces model source and artwork structure edits from the canonical contract", async () => {
    const editor = liveAgentEditor();
    const connected = await editor.client.connect("session-1.code");
    expect(connected.capabilities.editKinds).toEqual(
      expect.arrayContaining([
        "apply_model_source",
        "save_model_source_draft",
        "capture_component_definition",
      ]),
    );
  });
  it("announces every canonical simulation operation without an executor probe", async () => {
    const editor = liveAgentEditor({
      simulationService: async () => {
        throw new Error("capability announcement must not query executor");
      },
    });
    await editor.client.connect("session-1.code");
    const { capabilities } = await editor.client.capabilities();
    expect(capabilities.resources?.simulation?.operations).toEqual(
      AgentSimulationResourceRequestSchema.options.map(
        (schema) => schema.shape.operation.value,
      ),
    );
    expect(capabilities.resources?.simulation?.operations).toEqual(
      expect.arrayContaining([
        "run",
        "authoring-help",
        "catalog",
        "history",
        "history-usage",
        "history-delete",
      ]),
    );
  });

  it("keeps the strict 0.17.170 handshake usable and negotiates record for a new client", async () => {
    const editor = liveAgentEditor({
      simulationService: async () => {
        throw new Error("no executor probe");
      },
    });
    const legacy = editor.service.handle({
      apiVersion: "3.0",
      requestId: "old",
      operation: "capabilities",
    });
    if (!legacy.ok || legacy.operation !== "capabilities")
      throw Error("Missing capabilities");
    const operations = legacy.capabilities.resources?.simulation?.operations;
    expect(operations).toContain("catalog");
    expect(operations).not.toContain("record");
    await editor.client.connect("session-1.code");
    expect(
      (await editor.client.capabilities()).capabilities.resources?.simulation
        ?.operations,
    ).toEqual(expect.arrayContaining(["record", "catalog"]));
  });

  it("retries only a rejected capability extension against a previous site", async () => {
    const editor = liveAgentEditor({
      simulationService: async () => {
        throw new Error("no executor probe");
      },
    });
    await editor.client.connect("session-1.code");
    const send = vi.spyOn(editor.http, "circuit");
    send.mockRejectedValueOnce(
      transportFailure("INVALID_REQUEST", "Unexpected capability option", 400),
    );
    const { capabilities } = await editor.client.capabilities({ force: true });
    expect(capabilities.resources?.simulation?.operations).not.toContain(
      "record",
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[2]).toMatchObject({
      operation: "capabilities",
      includeRunRecord: true,
    });
    expect(send.mock.calls[1]?.[2]).not.toHaveProperty("includeRunRecord");
    send.mockRejectedValueOnce(
      transportFailure("SCOPE_REQUIRED", "Denied", 403),
    );
    await expect(
      editor.client.capabilities({ force: true }),
    ).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("omits simulation operations when this editor host does not enable simulation", async () => {
    const editor = liveAgentEditor();
    await editor.client.connect("session-1.code");
    expect(
      (await editor.client.capabilities()).capabilities.resources?.simulation,
    ).toBeUndefined();
  });
});
