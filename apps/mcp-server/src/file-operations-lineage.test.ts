import { AgentSessionError } from "@icm/agent-client";
import { it, expect } from "vitest";
import { openGalleryEntry } from "./file-operations.js";

it("keeps shared tests and rights when an older relay rejects lineage", async () => {
  const reads: unknown[] = [];
  await expect(
    openGalleryEntry(
      {
        async projectResource(request) {
          reads.push(request);
          if ("includeLineage" in request)
            throw new AgentSessionError(
              "INVALID_REQUEST",
              "unknown field",
              "request-rejected",
            );
          throw new Error("legacy read");
        },
        async fileResource() {
          throw new Error("unexpected write");
        },
      },
      "ota",
      false,
    ),
  ).rejects.toThrow("legacy read");
  expect(reads).toMatchObject([
    { includeLineage: true },
    { includeSimulation: true, includeRights: true },
  ]);
});
