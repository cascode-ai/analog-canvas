import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PluginCatalog } from "./plugin-catalog";
import { pluginListing } from "./plugin-listing";
import { pluginsIndexFixture } from "./plugins-index.test-fixture";

const listing = pluginListing(structuredClone(pluginsIndexFixture));
const markup = renderToStaticMarkup(<PluginCatalog listing={listing} />);

/** One card's markup, by the plugin's name. */
function card(name: string): string {
  const start = markup.indexOf(`aria-label="${name}"`);
  expect(start, name).toBeGreaterThan(-1);
  return markup.slice(start, markup.indexOf("</article>", start));
}

describe("the plugin catalog (#2709)", () => {
  it("groups the cards by where the plugins run, in a fixed order", () => {
    const titles = [
      "EDA tools",
      "Agent Skills and MCP servers",
      "Command-line tools",
    ].map((title) => markup.indexOf(`<h2>${title}</h2>`));
    expect(titles.every((at) => at > -1)).toBe(true);
    expect([...titles].sort((a, b) => a - b)).toEqual(titles);
    const eda = markup.slice(titles[0], titles[1]);
    expect(eda).toContain('aria-label="Virtuoso to Project"');
    expect(eda).toContain('aria-label="Virtuoso to RNL"');
    expect(eda).not.toContain('aria-label="Review Skill"');
  });

  it("shows where each plugin runs, how to install it, its Canvas step, maintainers and status", () => {
    const tool = card("Netlist Tool");
    expect(tool).toContain("Python 3.9 or newer");
    expect(tool).toContain(
      'href="https://github.com/cascode-ai/analog-canvas-plugins/releases/download/netlist-tool-v1.2.0/netlist-tool-1.2.0.zip"',
    );
    expect(tool).toContain(
      'href="https://github.com/cascode-ai/analog-canvas-plugins/releases/download/netlist-tool-v1.2.0/SHA256SUMS.txt"',
    );
    expect(tool).toContain(
      "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
    );
    expect(tool).toContain("Project File import and export (project-file 48)");
    expect(tool).toContain("eda-source 1");
    expect(tool).toContain(">carol<");
    expect(tool).toContain(">Active<");

    const skill = card("Review Skill");
    expect(skill).toContain("<code>npx review-skill install</code>");
    expect(skill).toContain("Agent and MCP (agent-api 3.0)");
    expect(skill).toContain(">alice, bob<");
    expect(skill).toContain(">Needs a maintainer<");

    expect(card("Virtuoso to Project")).toContain(
      'No release yet: see Install in its <a href="https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/virtuoso-project">README</a>',
    );
    const rnl = card("Virtuoso to RNL");
    expect(rnl).toContain(
      'href="https://github.com/example/virtuoso-rnl/releases/latest"',
    );
    expect(rnl).toContain("RNL import and export (rnl 0.4)");
    expect(rnl).toContain(">Not listed<");
  });

  it("renders an author's markup as the text it is", () => {
    const skill = card("Review Skill");
    expect(skill).toContain(
      "Reviews a drawing &lt;b&gt;before&lt;/b&gt; **export**; see [notes](https://example.com) &lt;img src=x onerror=&quot;alert(1)&quot;&gt;.",
    );
    expect(markup).not.toMatch(/<(?:b|img|strong|em)\b/u);
    expect(markup).not.toContain('href="https://example.com"');
  });

  it("says so when the index lists nothing", () => {
    expect(
      renderToStaticMarkup(
        <PluginCatalog listing={{ ...listing, plugins: [] }} />,
      ),
    ).toContain("No plugins are listed yet.");
  });
});
