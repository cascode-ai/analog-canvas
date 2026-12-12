import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  FOCUSED_TOOLS,
  canonicalSimulationSchema,
  focusedTools,
} from "./focused-tools.js";
import { callTool, listToolDefinitions, toolInputSchema } from "./tools.js";
import {
  selectToolSchema,
  contractOperations,
  variants,
  properties,
  node,
} from "./tool-contracts.js";
import * as inline from "./inline-schema.js";
import { inlineSchema } from "./inline-schema.js";
import { declarationSchema } from "./declaration-schema.js";
import { describeToolContract } from "./tools.js";
import { simulationArguments } from "./operation-arguments.js";

// The first tool listing builds every tool's contract: about a second
// alone, and past the 5 s a test gets beside the full suite on a CI runner.
// Each worker builds them once, here, outside any one test's time.
beforeAll(() => void listToolDefinitions(), 30_000);

describe("focused tools", () => {
  it("exposes the common shape even to a host that ignores union and pattern keywords", async () => {
    const schema = (name: string) =>
      (
        listToolDefinitions().find((tool) => tool.name === name)!
          .inputSchema as any
      ).properties;
    const transform = schema("circuit_transform").actions.items;
    expect(transform).toMatchObject({
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: expect.arrayContaining([
            "move",
            "rotate",
            "mirror",
            "set-cell-symbol-size",
            "set-cell-pin-order",
          ]),
        },
        target: { type: "object" },
        position: { type: "object" },
      },
    });
    expect(transform.properties.kind.enum).toHaveLength(10);
    expect(transform.oneOf).toHaveLength(10);
    expect(schema("user_components").request).toMatchObject({
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: expect.arrayContaining(["list", "read", "publish"]),
        },
        query: { type: "string" },
      },
    });
    const rejected = await callTool(
      "circuit_wire",
      { actions: [{ kind: "connect", from: "private", to: "private" }] },
      {} as never,
    );
    const issues = JSON.parse(rejected.content[0]!.text!).error.issues;
    expect(
      issues.map((issue: { path: string[] }) => issue.path.at(-1)),
    ).toEqual(["from", "to"]);
    for (const issue of issues) {
      expect(issue.message).toContain('"kind":"pin"');
      expect(issue.message).toContain("describe_tool");
      expect(issue.message).not.toContain("private");
    }
  });

  it("projects request.operation consistently for every focused simulation file variant", () => {
    for (const { name, source, operations } of FOCUSED_TOOLS) {
      if (source !== "simulation_files") continue;
      const declaration = listToolDefinitions().find(
        (t) => t.name === name,
      )?.inputSchema;
      expect(declaration).toBeDefined();
      for (const operation of operations) {
        const answer = describeToolContract({
          tool: name,
          operations: [operation],
        }) as { inputSchema: Record<string, unknown> };
        for (const schema of [declaration, answer.inputSchema]) {
          const request = node(properties(inlineSchema(node(schema))).request);
          for (const branch of variants(request)) {
            expect(branch.required, name + "." + operation).toContain(
              "operation",
            );
            expect(properties(branch)).not.toHaveProperty("action");
          }
        }
      }
    }
  });

  it("keeps bus member targets discoverable and strictly validated in circuit_wire", async () => {
    const schema = listToolDefinitions().find(
      (tool) => tool.name === "circuit_wire",
    )!.inputSchema as any;
    const connect = schema.properties.actions.items.oneOf.find(
      (action: any) => action.properties.kind.const === "connect",
    );
    const exact = declarationSchema(
      selectToolSchema(toolInputSchema("apply_actions")!, ["connect"]),
    ) as any;
    const exactConnect = exact.properties.actions.items;
    const targetSchema = connect.patternProperties["^(from|to)$"];
    expect(targetSchema).toEqual(
      declarationSchema(exactConnect.properties.from, "circuit_wire"),
    );
    expect(targetSchema).toEqual(
      declarationSchema(exactConnect.properties.to, "circuit_wire"),
    );
    expect(connect.additionalProperties).toBe(false);
    expect(connect.required).toEqual(exactConnect.required);
    for (const end of ["from", "to"]) {
      expect(connect.properties[end]).toMatchObject({
        type: "object",
        properties: { kind: { type: "string" } },
      });
      for (const kind of ["pin", "junction", "route-segment"]) {
        const target = targetSchema.oneOf.find(
          (branch: any) => branch.properties.kind.const === kind,
        );
        expect(target.properties.memberId).toMatchObject({
          type: "string",
          maxLength: 256,
        });
        expect(target.required).not.toContain("memberId");
        expect(target.properties.memberIds).toMatchObject({
          type: "array",
          minItems: 1,
          maxItems: 256,
          items: { type: "string", maxLength: 256 },
        });
        expect(target.properties.selectionExpression).toMatchObject({
          type: "string",
          maxLength: 256,
        });
        expect(target.required).not.toContain("memberIds");
        expect(target.required).not.toContain("selectionExpression");
      }
    }
    const invalid = await callTool(
      "circuit_wire",
      {
        actions: [
          {
            kind: "connect",
            from: {
              kind: "pin",
              instance: "X1",
              pin: "DATA<3:0>",
              memberId: 2,
            },
            to: { kind: "point", x: 100, y: 100 },
          },
        ],
      },
      {} as never,
    );
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]!.text).toContain("INVALID_TOOL_INPUT");
    const tooWide = await callTool(
      "circuit_wire",
      {
        actions: [
          {
            kind: "connect",
            from: {
              kind: "junction",
              junction: "trunk-end",
              memberIds: Array.from(
                { length: 257 },
                (_, index) => `member-${index}`,
              ),
            },
            to: { kind: "point", x: 100, y: 100 },
          },
        ],
      },
      {} as never,
    );
    expect(tooWide.isError).toBe(true);
    expect(tooWide.content[0]!.text).toContain("INVALID_TOOL_INPUT");
    for (const selection of [
      { memberIds: [2] },
      { memberIds: ["bit"], unknownSelection: true },
      { memberId: "bit", memberIds: ["bit"] },
      { memberIds: ["bit"], selectionExpression: "DATA<0>" },
    ]) {
      const rejected = await callTool(
        "circuit_wire",
        {
          actions: [
            {
              kind: "connect",
              from: { kind: "junction", junction: "trunk-end", ...selection },
              to: { kind: "point", x: 100, y: 100 },
            },
          ],
        },
        {} as never,
      );
      expect(rejected.isError).toBe(true);
      expect(rejected.content[0]!.text).toContain("INVALID_TOOL_INPUT");
    }
  });

  it("omits repetitive scalar bounds only in discovery while preserving domain bounds and exact rejection", async () => {
    const exact = {
      type: "object",
      properties: {
        coordinate: {
          type: "integer",
          minimum: Number.MIN_SAFE_INTEGER,
          maximum: Number.MAX_SAFE_INTEGER,
        },
        count: { type: "integer", minimum: 1, maximum: 64 },
        identifier: { type: "string", minLength: 1 },
        pair: { type: "string", minLength: 2 },
        labelEnd: { type: "string", enum: ["start", "end"] },
      },
    };
    expect(declarationSchema(exact, "circuit_place")).toEqual({
      type: "object",
      properties: {
        coordinate: { type: "integer" },
        count: { type: "integer", minimum: 1, maximum: 64 },
        identifier: { type: "string" },
        pair: { type: "string", minLength: 2 },
        labelEnd: { enum: ["start", "end"] },
      },
    });
    expect(exact.properties.coordinate.maximum).toBe(Number.MAX_SAFE_INTEGER);
    const coordinate = describeToolContract({
      tool: "circuit_place",
      operations: ["place-component"],
      field: "/actions/*/position/x",
    }) as any;
    expect(JSON.stringify(coordinate)).toContain(
      String(Number.MAX_SAFE_INTEGER),
    );
    const rejected = await callTool(
      "circuit_place",
      {
        actions: [
          {
            kind: "place-component",
            symbol: "resistor",
            reference: "R1",
            position: { x: Number.MAX_SAFE_INTEGER + 1, y: 0 },
          },
        ],
      },
      {} as any,
    );
    expect(rejected.isError).toBe(true);
  });
  it.each(FOCUSED_TOOLS)(
    "$name derives its full contract and delegates unchanged",
    async ({ name, source, operations }) => {
      const handle = vi.fn(async () => ({ ok: true, receipt: "unchanged" }));
      const originals = [...new Set(FOCUSED_TOOLS.map((t) => t.source))].map(
        (name) => ({
          definition: {
            name,
            description: "test source",
            inputSchema: toolInputSchema(name)!,
          },
          handle,
        }),
      );
      const tool = focusedTools(originals, () => "test").find(
        (t) => t.definition.name === name,
      )!;
      const selected = selectToolSchema(toolInputSchema(source)!, operations);
      expect(tool.definition.inputSchema).toEqual(
        source === "simulation_files"
          ? canonicalSimulationSchema(selected)
          : selected,
      );
      expect(contractOperations(tool.definition.inputSchema)).toEqual(
        [...operations].sort(
          (a, b) =>
            contractOperations(toolInputSchema(source)!).indexOf(a) -
            contractOperations(toolInputSchema(source)!).indexOf(b),
        ),
      );
      for (const operation of operations) {
        const args =
          source === "apply_actions"
            ? { actions: [{ kind: operation }] }
            : {
                request: {
                  [source === "simulation" ? "operation" : "action"]: operation,
                },
              };
        const session = { identity: "same session" };
        await expect(tool.handle(args, session)).resolves.toEqual({
          ok: true,
          receipt: "unchanged",
        });
        expect(handle).toHaveBeenLastCalledWith(args, session);
      }
      await expect(
        tool.handle(
          source === "apply_actions"
            ? { actions: [{ kind: "not-in-this-tool" }] }
            : { request: { operation: "not-in-this-tool" } },
          {},
        ),
      ).rejects.toMatchObject({ code: "INVALID_TOOL_OPERATION" });
    },
  );

  it.each([
    ["simulation_edit", "simulation_files", { request: { action: "update" } }],
    [
      "simulation_run",
      "simulation",
      { request: { operation: "start" }, waitMs: "bad" },
    ],
    [
      "circuit_place",
      "apply_actions",
      {
        actions: [
          {
            kind: "place-component",
            symbol: "made-up",
            position: { x: 0.5, y: 2 },
          },
        ],
      },
    ],
    ["circuit_wire", "apply_actions", { actions: [] }],
  ])(
    "%s retains original strict validation before touching a session",
    async (focused, original, args) => {
      const a = await callTool(focused as string, args, {} as never);
      const b = await callTool(original as string, args, {} as never);
      expect(a).toEqual(b);
      expect(a.isError).toBe(true);
      expect(a.content[0]!.text).toContain("INVALID_TOOL_INPUT");
    },
  );

  it("uses numeric items for homogeneous closed tuples without changing the canonical schema", () => {
    const validator = z.strictObject({
      range: z.tuple([z.number(), z.number()]),
    });
    const canonical = z.toJSONSchema(validator);
    const before = structuredClone(canonical);
    const projected = declarationSchema(canonical) as any;
    expect(projected.properties.range.items).toEqual({ type: "number" });
    expect(projected.properties.range.maxItems).toBe(2);
    expect(projected.properties.range.prefixItems).toBeUndefined();
    expect(canonical).toEqual(before);
    expect(validator.safeParse({ range: [1, 2] }).success).toBe(true);
    expect(validator.safeParse({ range: [1, 2, 3] }).success).toBe(false);
    expect(validator.safeParse({ range: ["1", "2"] }).success).toBe(false);
    const optional = {
      type: "array",
      prefixItems: [{ type: "number" }, { type: "number" }],
      items: false,
      minItems: 1,
    };
    expect(declarationSchema(optional).minItems).toBe(1);
    const mixed = z.toJSONSchema(z.tuple([z.string(), z.number()]));
    expect(declarationSchema(mixed)).toEqual(inlineSchema(mixed));
  });

  it("sends each focused input schema within 5,000 bytes without references", () => {
    for (const tool of listToolDefinitions().filter((t) =>
      FOCUSED_TOOLS.some((f) => f.name === t.name),
    )) {
      expect(JSON.stringify(tool.inputSchema), tool.name).not.toContain(
        '"$ref"',
      );
      expect(
        Buffer.byteLength(JSON.stringify(tool.inputSchema)),
        tool.name,
      ).toBeLessThanOrEqual(5000);
    }
  });

  it("defers only RichText detail while preserving exact offline discovery and runtime rejection", async () => {
    const schema = listToolDefinitions().find((t) => t.name === "circuit_text")!
      .inputSchema as any;
    const label = schema.properties.actions.items.oneOf.find(
      (s: any) => s.properties.kind.const === "add-label",
    );
    expect(label.properties.text.anyOf[0].type).toBe("string");
    expect(label.properties.text.anyOf[1].description).toContain(
      "describe_tool",
    );
    const exact = describeToolContract({
      tool: "circuit_text",
      operations: ["add-label"],
      field: "/actions/*/text",
    }) as any;
    expect(JSON.stringify(exact)).toContain('"runs"');
    expect(JSON.stringify(exact)).toContain('"fraction"');
    expect(exact.error).toBeUndefined();
    const invalid = await callTool(
      "circuit_text",
      {
        actions: [
          {
            kind: "annotate",
            text: { fake: "not-richtext" },
            position: { x: 0, y: 0 },
          },
        ],
      },
      {} as never,
    );
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]!.text).toContain("INVALID_TOOL_INPUT");
  });
});

describe("one envelope for simulation tools (#1231)", () => {
  function sourceTool() {
    const calls: unknown[] = [];
    const originals = [
      ...new Set(FOCUSED_TOOLS.map((entry) => entry.source)),
    ].map((source) => ({
      definition: {
        name: source,
        description: "canonical",
        inputSchema: toolInputSchema(source)!,
      },
      handle: async (args: unknown) => {
        calls.push(args);
        return { ok: true };
      },
    }));
    const tool = focusedTools(originals, () => "focused").find(
      (entry) => entry.definition.name === "simulation_source",
    )!;
    // Pure routing fixture: use the same normalization function as execution.
    const fields = new Set(
      Object.keys((toolInputSchema("simulation_files") as any).properties),
    );
    return {
      tool: {
        handle: (args: unknown, session: object) =>
          tool.handle(simulationArguments(args, fields, "action"), session),
      },
      calls,
    };
  }

  it("puts flat arguments in the request and each detail where it belongs", async () => {
    const { tool, calls } = sourceTool();
    await tool.handle({ action: "list" }, {});
    await tool.handle({ action: "read", path: "tb.cir", detail: "text" }, {});
    await tool.handle(
      { request: { action: "read", path: "tb.cir", detail: "full" } },
      {},
    );
    await tool.handle(
      { request: { action: "read", path: "tb.cir" }, detail: "mapped" },
      {},
    );
    expect(calls).toEqual([
      { request: { action: "list" } },
      { request: { action: "read", path: "tb.cir", detail: "text" } },
      { request: { action: "read", path: "tb.cir" }, detail: "full" },
      { request: { action: "read", path: "tb.cir", detail: "mapped" } },
    ]);
  });

  it("finds where arguments name their operation once per tool, not on every call (#2697)", async () => {
    const originals = [
      ...new Set(FOCUSED_TOOLS.map((entry) => entry.source)),
    ].map((source) => ({
      definition: {
        name: source,
        description: "canonical",
        inputSchema: toolInputSchema(source)!,
      },
      handle: async () => ({ ok: true }),
    }));
    const tool = focusedTools(originals, () => "focused").find(
      (entry) => entry.definition.name === "circuit_view",
    )!;
    const args = { actions: [{ kind: "focus" }] };
    await tool.handle(args, {});
    const inlined = vi.spyOn(inline, "inlineSchema");
    try {
      await expect(tool.handle(args, {})).resolves.toEqual({ ok: true });
      await expect(
        tool.handle({ actions: [{ kind: "connect" }] }, {}),
      ).rejects.toMatchObject({ code: "INVALID_TOOL_OPERATION" });
      expect(inlined).not.toHaveBeenCalled();
    } finally {
      inlined.mockRestore();
    }
  });

  it("points flat or wrapped arguments outside the tool at the focused tool that serves them", async () => {
    const { tool, calls } = sourceTool();
    for (const args of [
      { action: "update" },
      { request: { action: "update" } },
    ])
      await expect(tool.handle(args, {})).rejects.toMatchObject({
        code: "INVALID_TOOL_OPERATION",
        message: "update is served by simulation_edit.",
      });
    expect(calls).toEqual([]);
  });
});
