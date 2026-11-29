import { expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pluginsIndexFixture } from "../apps/editor/src/features/plugins/plugins-index.test-fixture.ts";
import { refreshPluginsIndex } from "./plugins-index.mjs";

const PAGES = "https://cascode-ai.github.io/analog-canvas-plugins/index.json";

async function withCopy(run) {
  const directory = await mkdtemp(join(tmpdir(), "plugins-index-"));
  const file = join(directory, "plugins-index.json");
  await writeFile(file, "the committed copy\n");
  try {
    await run(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

it("replaces the copy with the index the plugins repository publishes", async () => {
  await withCopy(async (file) => {
    const request = vi
      .fn()
      .mockImplementation(async () => Response.json(pluginsIndexFixture));
    await expect(refreshPluginsIndex({ request, file })).resolves.toEqual({
      plugins: 4,
      changed: true,
    });
    expect(request).toHaveBeenCalledWith(PAGES);
    // Verbatim, so the plugins repository's weekly check finds it current.
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(
      pluginsIndexFixture,
    );
    // Only a changed copy needs a new MCP release.
    await expect(refreshPluginsIndex({ request, file })).resolves.toEqual({
      plugins: 4,
      changed: false,
    });
  });
});

it("keeps the copy when the index cannot be fetched or read", async () => {
  await withCopy(async (file) => {
    for (const [response, message] of [
      [new Response("gone", { status: 404 }), /HTTP 404/u],
      [
        Response.json({ ...pluginsIndexFixture, indexVersion: 2 }),
        /indexVersion 2/u,
      ],
    ]) {
      await expect(
        refreshPluginsIndex({
          request: vi.fn().mockResolvedValue(response),
          file,
        }),
      ).rejects.toThrow(message);
      expect(await readFile(file, "utf8")).toBe("the committed copy\n");
    }
  });
});
