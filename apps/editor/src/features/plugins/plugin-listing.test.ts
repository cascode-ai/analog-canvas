import { describe, expect, it } from "vitest";

import { pluginListing } from "./plugin-listing";
import { pluginsIndexFixture } from "./plugins-index.test-fixture";

const fixture = () => structuredClone(pluginsIndexFixture);

describe("the plugin listing (#2709)", () => {
  it("lists each indexed plugin with how to install it, the Canvas step it pairs with and its status", () => {
    const listing = pluginListing(fixture());
    expect(listing.contributing).toBe(
      "https://github.com/cascode-ai/analog-canvas-plugins/blob/main/CONTRIBUTING.md",
    );
    expect(listing.plugins.map((plugin) => plugin.id)).toEqual([
      "netlist-tool",
      "review-skill",
      "virtuoso-project",
      "virtuoso-rnl",
    ]);
    const [tool, skill, project, rnl] = listing.plugins;
    expect(tool).toEqual({
      id: "netlist-tool",
      name: "Netlist Tool",
      description: "Converts netlists into Project files.",
      kind: "tool",
      runsIn: "Python 3.9 or newer",
      install: {
        type: "release",
        version: "1.2.0",
        download:
          "https://github.com/cascode-ai/analog-canvas-plugins/releases/download/netlist-tool-v1.2.0/netlist-tool-1.2.0.zip",
        sha256:
          "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
        sums: "https://github.com/cascode-ai/analog-canvas-plugins/releases/download/netlist-tool-v1.2.0/SHA256SUMS.txt",
      },
      // An interface Canvas names no step for yet keeps its key.
      pairsWith: [
        { interface: "eda-source", version: "1", step: "eda-source" },
        {
          interface: "project-file",
          version: "48",
          step: "Project File import and export",
        },
      ],
      maintainers: ["carol"],
      status: "active",
      source:
        "https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/netlist-tool",
    });
    expect(skill).toMatchObject({
      install: { type: "command", command: "npx review-skill install" },
      pairsWith: [
        { interface: "agent-api", version: "3.0", step: "Agent and MCP" },
      ],
      maintainers: ["alice", "bob"],
      status: "needs-maintainer",
    });
    // Only pre-releases so far: the folder's README says how to install.
    expect(project).toMatchObject({
      install: {
        type: "readme",
        url: "https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/virtuoso-project",
      },
      status: "active",
    });
    expect(rnl).toMatchObject({
      install: {
        type: "link",
        url: "https://github.com/example/virtuoso-rnl/releases/latest",
      },
      pairsWith: [
        { interface: "rnl", version: "0.4", step: "RNL import and export" },
      ],
      maintainers: [],
    });
  });

  it("keeps the author's text as written", () => {
    expect(pluginListing(fixture()).plugins[1]!.description).toBe(
      'Reviews a drawing <b>before</b> **export**; see [notes](https://example.com) <img src=x onerror="alert(1)">.',
    );
  });

  it("refuses an index it cannot read, rather than list part of it", () => {
    for (const [change, message] of [
      [(index) => (index.indexVersion = 2), /indexVersion 2/u],
      [(index) => (index.plugins[0].kind = "editor"), /netlist-tool: kind/u],
      [
        (index) => (index.plugins[1].status = "retired"),
        /review-skill: status/u,
      ],
      [
        (index) => (index.plugins[3].source = "http://example.com/x"),
        /virtuoso-rnl: source/u,
      ],
      [
        (index) =>
          (index.plugins[0].latest.download = "javascript:alert(1)//x.zip"),
        /netlist-tool: latest/u,
      ],
      [(index) => (index.plugins[2].name = ""), /virtuoso-project: name/u],
      [
        (index) => (index.plugins[3].id = index.plugins[2].id),
        /Duplicate plugin virtuoso-project/u,
      ],
    ] as const satisfies readonly [
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (index: any) => unknown,
      RegExp,
    ][]) {
      const index = fixture();
      change(index);
      expect(() => pluginListing(index)).toThrow(message);
    }
  });
});
