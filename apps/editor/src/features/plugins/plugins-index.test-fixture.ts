/**
 * A plugins index as the plugins repository publishes it (`indexVersion` 1):
 * one plugin of each kind, each way to install and both statuses, and a
 * description written in markup. Sorted by id, as the index is.
 */
export const pluginsIndexFixture = {
  indexVersion: 1,
  plugins: [
    {
      id: "netlist-tool",
      name: "Netlist Tool",
      description: "Converts netlists into Project files.",
      kind: "tool",
      runsIn: "Python 3.9 or newer",
      worksWith: { "eda-source": "1", "project-file": "48" },
      maintainers: ["carol"],
      hosting: "hosted",
      version: "1.2.0",
      source:
        "https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/netlist-tool",
      latest: {
        version: "1.2.0",
        download:
          "https://github.com/cascode-ai/analog-canvas-plugins/releases/download/netlist-tool-v1.2.0/netlist-tool-1.2.0.zip",
        sha256:
          "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
      },
    },
    {
      id: "review-skill",
      name: "Review Skill",
      description:
        'Reviews a drawing <b>before</b> **export**; see [notes](https://example.com) <img src=x onerror="alert(1)">.',
      kind: "agent",
      runsIn: "Claude Code or Codex",
      worksWith: { "agent-api": "3.0" },
      maintainers: ["alice", "bob"],
      hosting: "registered",
      source: "https://github.com/example/review-skill",
      install: "npx review-skill install",
      status: "needs-maintainer",
    },
    {
      id: "virtuoso-project",
      name: "Virtuoso to Project",
      description: "Converts a Virtuoso schematic into a Project file.",
      kind: "eda",
      runsIn: "Cadence Virtuoso",
      worksWith: { "agent-api": "3.0", "project-file": "48" },
      maintainers: ["dave"],
      hosting: "hosted",
      version: "0.1.0-rc.1",
      source:
        "https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/virtuoso-project",
      latest: null,
    },
    {
      id: "virtuoso-rnl",
      name: "Virtuoso to RNL",
      description: "Exports Virtuoso schematics as RNL files.",
      kind: "eda",
      runsIn: "Cadence Virtuoso IC6.1.8",
      worksWith: { rnl: "0.4" },
      maintainers: [],
      hosting: "registered",
      source: "https://github.com/example/virtuoso-rnl",
      install: "https://github.com/example/virtuoso-rnl/releases/latest",
    },
  ],
};
