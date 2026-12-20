import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { inlineSchema } from "./inline-schema.js";
import {
  ContractQueryError,
  TOOL_LISTING_BUDGET,
  ToolContractRegistry,
  selectToolSchema,
} from "./tool-contracts.js";
import {
  callTool,
  describeToolContract,
  listToolDefinitions,
  toolInputSchema,
} from "./tools.js";
import { readResourceContent } from "./resources.js";

const text = (result: Awaited<ReturnType<typeof callTool>>) =>
  JSON.parse(result.content[0]!.text!);

// The first tool listing builds every tool's contract: about a second
// alone, and past the 5 s a test gets beside the full suite on a CI runner.
// Each worker builds them once, here, outside any one test's time.
beforeAll(() => void listToolDefinitions(), 30_000);

describe("on-demand tool contracts", () => {
  it("exposes User Components separately from Gallery with fixed-version insertion and principal-owned publication", () => {
    const selected = describeToolContract({
      tool: "user_components",
      operations: ["insert", "publish"],
    }) as { inputSchema: Record<string, unknown> };
    const contract = JSON.stringify(selected.inputSchema);
    expect(contract).toContain("expectedLibraryRevision");
    expect(contract).toContain("sourceRevision");
    expect(contract).toContain("idempotencyKey");
    expect(contract).not.toContain('"author"');
  });
  it("discovers operations offline without returning every input schema", async () => {
    const result = await callTool("describe_tool", {}, {} as never);
    expect(result.isError).not.toBe(true);
    const directory = text(result);
    expect(
      directory.tools.find((t: { name: string }) => t.name === "apply_actions")
        .operations,
    ).toContain("connect");
    expect(
      directory.tools.find((t: { name: string }) => t.name === "simulation")
        .operations,
    ).toContain("prepare");
    expect(directory.tools.every((t: object) => !("inputSchema" in t))).toBe(
      true,
    );
  });

  it("finds focused routes and the five file-only operations without guessing between unrelated intents", async () => {
    for (const [operation, preferred] of [
      ["place-component", "circuit_place"],
      ["connect", "circuit_wire"],
      ["move", "circuit_transform"],
      ["undo", "apply_actions"],
      ["start", "simulation_run"],
      ["prepare-plot", "simulation_plot"],
      ["read", null],
      ...[
        "downloads",
        "transfer-capabilities",
        "download-v2",
        "downloads-v2",
        "release-download",
      ].map((op) => [op, "simulation_files"]),
    ]) {
      const result = text(
        await callTool("describe_tool", { operation }, {} as never),
      );
      expect(result.preferred, operation!).toBe(preferred);
      if (preferred)
        expect(result.routes).toContainEqual(
          expect.objectContaining({
            lookup: { tool: preferred, operations: [operation] },
          }),
        );
    }
  });

  it("lets a tools-only host read the same catalog, sections and full expression tree in order", async () => {
    for (const resource of [
      "analog-canvas://catalog/builtins?symbols=resistor",
      "analog-canvas://reference/authoring?section=Place%20and%20name",
      "analog-canvas://contract/tools/simulation_output",
    ]) {
      let data = "";
      for (;;) {
        const page = text(
          await callTool(
            "describe_tool",
            { resource, offset: data.length },
            {} as never,
          ),
        );
        expect(page).toMatchObject({
          uri: resource,
          offset: data.length,
          text: expect.any(String),
        });
        data += page.text;
        if (page.nextOffset === undefined) break;
        expect(page.nextOffset).toBe(data.length);
      }
      expect(data).toBe(readResourceContent(resource, "web").text);
    }
    for (const query of [
      { resource: "https://other.test" },
      { resource: "analog-canvas://missing" },
      { resource: "analog-canvas://reference/quickstart", tool: "connect" },
      { offset: 1 },
    ])
      expect(
        (await callTool("describe_tool", query, {} as never)).isError,
      ).toBe(true);
  });

  it("selects several high-level actions with their original array and call constraints", () => {
    const all = inlineSchema(toolInputSchema("apply_actions")!);
    const result = describeToolContract({
      tool: "apply_actions",
      operations: ["undo", "redo"],
    }) as { inputSchema: Record<string, unknown> };
    const selected = inlineSchema(result.inputSchema) as any;
    expect(selected.properties.documentId).toEqual(
      (all as any).properties.documentId,
    );
    expect(selected.required).toEqual(all.required);
    expect(selected.additionalProperties).toBe(false);
    expect(selected.properties.actions.minItems).toBe(1);
    expect(selected.properties.actions.maxItems).toBeUndefined();
    expect(
      selected.properties.actions.items.oneOf.map(
        (s: any) => s.properties.kind.const,
      ),
    ).toEqual(["undo", "redo"]);
    // A query does not narrow the registered executor or subsequent full contracts.
    expect(JSON.stringify(toolInputSchema("apply_actions"))).toContain(
      "place-components",
    );
  });

  it("keeps the real property named title and resolves precise formats, not all plot details", () => {
    const result = describeToolContract({
      tool: "simulation_files",
      operations: ["prepare-plot"],
      field: "/request/formats",
    }) as any;
    expect(result.variants).toHaveLength(1);
    expect(result.variants[0]).toMatchObject({
      required: false,
      operations: ["prepare-plot"],
      schema: {
        type: "array",
        minItems: 1,
        items: { type: "string", enum: ["png", "svg", "pdf"] },
      },
    });
    expect(JSON.stringify(result)).not.toContain('"panels"');
    const title = describeToolContract({
      tool: "simulation_files",
      operations: ["prepare-plot"],
      field: "/request/title",
    }) as any;
    expect(title.variants[0].schema).toEqual({ type: "string" });
  });

  it("keeps each union field alternative and required status, including array elements", () => {
    const result = describeToolContract({
      tool: "apply_actions",
      operations: ["undo", "redo"],
      field: "/actions/*/kind",
    }) as any;
    expect(
      result.variants.map((v: any) => [v.schema.const, v.required]),
    ).toEqual([
      ["undo", true],
      ["redo", true],
    ]);
  });

  it("supports a discriminator enum without loosening unrelated fields", () => {
    const schema = selectToolSchema(toolInputSchema("import_file")!, [
      "inspect",
    ]);
    expect((schema.properties as any).action.enum).toEqual(["inspect"]);
    expect(schema.additionalProperties).toBe(false);
  });

  it("resolves reused definitions but does not traverse authored examples as schemas", () => {
    const shared = z.strictObject({
      title: z.string(),
      formats: z.array(z.enum(["png", "svg"])),
    });
    const original = z.toJSONSchema(
      z.strictObject({
        request: z.discriminatedUnion("action", [
          z.strictObject({ action: z.literal("one"), value: shared }),
          z.strictObject({ action: z.literal("two"), value: shared }),
        ]),
      }),
      { reused: "ref" },
    );
    const selected = selectToolSchema(original, ["one"]) as any;
    expect(
      selected.properties.request.properties.value.properties.title.type,
    ).toBe("string");
    expect(JSON.stringify(selected)).not.toContain('"$ref"');
  });

  it("preserves the canonical structure-edit guidance instead of confusing actions and edits", async () => {
    const response = text(
      await callTool(
        "describe_tool",
        { editKind: "set_cell_symbol_presentation" },
        {} as never,
      ),
    );
    expect(response.inputSchema).toEqual(
      JSON.parse(
        readResourceContent(
          "analog-canvas://contract/edits/set_cell_symbol_presentation",
        ).text,
      ),
    );
    expect(response.inputSchema["x-transaction"].form).toBe("structureEdits");
    expect(
      text(
        await callTool("describe_tool", { editKind: "connect" }, {} as never),
      ).error.code,
    ).toBe("UNKNOWN_EDIT_CONTRACT");
  });

  it("describes a Project structure edit too, as one for structureEdits (#1231)", async () => {
    const response = text(
      await callTool(
        "describe_tool",
        { editKind: "upsert_simulation_folder" },
        {} as never,
      ),
    );
    expect(response.inputSchema["x-transaction"].form).toBe("structureEdits");
    expect(JSON.stringify(response.inputSchema)).toContain("folder");
  });

  it.each([
    ["simulation_edit", "update"],
    ["simulation_data", "download"],
    ["simulation_data", "artifact"],
    ["simulation_plot", "prepare-plot"],
  ])(
    "keeps old %s.%s action links on both discovery paths",
    async (tool, operation) => {
      for (const operations of [[operation], undefined]) {
        const query = { tool, operations, field: "/request/action" };
        const current = describeToolContract({
          ...query,
          field: "/request/operation",
        });
        const result = text(
          await callTool("describe_tool", query, {} as never),
        );
        expect(result).toEqual({
          ...current,
          field: query.field,
          canonicalField: "/request/operation",
        });
        const params = new URLSearchParams({ field: query.field });
        if (operations) params.set("operations", operation);
        const uri = `analog-canvas://contract/tools/${tool}?${params}`;
        expect(JSON.parse(readResourceContent(uri).text)).toEqual(result);
      }
      expect(
        describeToolContract({
          tool: "simulation_files",
          operations: [operation],
          field: "/request/action",
        }),
      ).not.toHaveProperty("canonicalField");
    },
  );

  it("uses the same registry for parameterized resources and tool calls", async () => {
    const query = {
      tool: "simulation_files",
      operations: ["prepare-plot"],
      field: "/request/formats",
    };
    const result = text(await callTool("describe_tool", query, {} as never));
    expect(
      JSON.parse(
        readResourceContent(
          "analog-canvas://contract/tools/simulation_files?operations=prepare-plot&field=%2Frequest%2Fformats",
        ).text,
      ),
    ).toEqual(result);
  });

  it("describes the shared legacy expression contract without expanding its DAG repeatedly", () => {
    const upsert = describeToolContract({
      tool: "simulation_output",
      operations: ["upsert"],
      field: "/expression",
    }) as any;
    expect(upsert).toMatchObject({
      ok: false,
      error: { code: "CONTRACT_SELECTION_TOO_BROAD" },
      uri: "analog-canvas://contract/tools/simulation_output",
    });
    expect(
      readResourceContent("analog-canvas://contract/tools/simulation_output")
        .text,
    ).toContain('"operand"');
  });

  it.each([
    { operations: ["undo"] },
    { tool: "apply_actions", operations: ["not-an-action"] },
    { tool: "missing" },
    { tool: "simulation_files", field: "/request/missing" },
    { tool: "simulation_files", field: "/request/~2" },
    { tool: "simulation_files", field: "request/formats" },
    { tool: "apply_actions", editKind: "set_instance_reference" },
  ])(
    "rejects an invalid selector without a browser call: %j",
    async (query) => {
      const result = await callTool("describe_tool", query, {} as never);
      expect(result.isError).toBe(true);
      expect(text(result).error.code).not.toBe("TOOL_FAILURE");
    },
  );

  it("does not silently return a truncated contract", () => {
    const registry = new ToolContractRegistry(
      [
        {
          name: "large",
          description: "test",
          inputSchema: {
            type: "object",
            properties: {
              value: { type: "string", description: "x".repeat(100_000) },
            },
          },
        },
      ],
      "test-version",
    );
    expect(registry.describe({ tool: "large", field: "/value" })).toMatchObject(
      {
        ok: false,
        error: { code: "CONTRACT_SELECTION_TOO_BROAD" },
      },
    );
    // Alone, the tool names its operations and how to narrow, never a read
    // of the complete contract it just declined to send.
    const directory = registry.describe({ tool: "large" });
    expect(directory).not.toHaveProperty("inputSchema");
    expect(directory).toMatchObject({
      selection: "Name operations or a field to read exact fields.",
    });
    expect(() => selectToolSchema({ type: "object" }, ["missing"])).toThrow(
      ContractQueryError,
    );
  });

  it("answers a tool-only lookup with the operations to select when the whole contract outgrows a listing entry", async () => {
    for (const tool of ["apply_actions", "advanced_transact"]) {
      const result = await callTool("describe_tool", { tool }, {} as never);
      expect(result.isError).not.toBe(true);
      const answer = text(result);
      expect(answer).not.toHaveProperty("inputSchema");
      expect(answer.operations.length).toBeGreaterThan(10);
      expect(answer.selection).not.toContain("analog-canvas://");
      expect(Buffer.byteLength(result.content[0]!.text!)).toBeLessThan(
        TOOL_LISTING_BUDGET,
      );
    }
    // A contract that fits one listing entry still comes whole.
    expect(
      describeToolContract({ tool: "circuit_view" }) as object,
    ).toHaveProperty("inputSchema");
  });

  it("leaves the other payload forms out of an advanced_transact command answer", () => {
    const [kind] = (
      describeToolContract({ tool: "advanced_transact" }) as {
        operations: string[];
      }
    ).operations;
    const answer = describeToolContract({
      tool: "advanced_transact",
      operations: [kind!],
    }) as { inputSchema: Record<string, unknown> };
    const fields = Object.keys(
      (inlineSchema(answer.inputSchema) as { properties: object }).properties,
    );
    expect(fields).toContain("command");
    expect(fields).toContain("documentId");
    for (const form of [
      "edits",
      "structureEdits",
      "wireIntent",
      "semanticIntent",
    ])
      expect(fields).not.toContain(form);
  });

  it("sends tool results as compact JSON", async () => {
    const result = await callTool(
      "describe_tool",
      { tool: "apply_actions", operations: ["undo"] },
      {} as never,
    );
    const sent = result.content[0]!.text!;
    expect(sent).toBe(JSON.stringify(JSON.parse(sent)));
  });
});
