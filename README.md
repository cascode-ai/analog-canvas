<div align="center">

# <img src="apps/editor/public/icon.svg" width="44" align="texttop" alt=""> Analog Canvas

**The open gallery for analog circuits.**

Browse circuits shared by the community, open a copy in the schematic editor, and publish your own.<br>
AI Agents can help you draw and edit.

**[Browse the Gallery](https://analog-canvas.tokenzhang.com/)** ·
**[Share a circuit](docs/user/getting-started.md#gallery)** ·
**[Open the editor](https://analog-canvas.tokenzhang.com/editor)**

<a href="https://analog-canvas.tokenzhang.com/g/yvx5ag5p47"><img src="docs/assets/gallery/yvx5ag5p47.png" width="32%" alt="6-bit SAR ADC · CDAC, by Zengchun Chen"></a>
<a href="https://analog-canvas.tokenzhang.com/g/xjr6hy5ce5"><img src="docs/assets/gallery/xjr6hy5ce5.png" width="32%" alt="The Ring Counts: 2nd-order VCO ΔΣ ADC (Tiny Tapeout, sky130), by Zhishuai Zhang"></a>
<a href="https://analog-canvas.tokenzhang.com/g/fwh8wc37aj"><img src="docs/assets/gallery/fwh8wc37aj.png" width="32%" alt="Three-Stage Pseudo-Differential Operational Transconductance Amplifier, by Magic Li"></a>
<a href="https://analog-canvas.tokenzhang.com/g/mqqfbj7x4j"><img src="docs/assets/gallery/mqqfbj7x4j.png" width="32%" alt="ringamp, by Magic Li"></a>
<a href="https://analog-canvas.tokenzhang.com/g/q44rkdkb5b"><img src="docs/assets/gallery/q44rkdkb5b.png" width="32%" alt="Hybrid-Tuned Differential Ring VCO Cell, by Elara"></a>
<a href="https://analog-canvas.tokenzhang.com/g/x75q6ba938"><img src="docs/assets/gallery/x75q6ba938.png" width="32%" alt="Cascaded Two-Stage Rail-to-Rail Operational Amplifier, by boboIC"></a>

More than 2,600 circuits from over 200 [contributors](https://analog-canvas.tokenzhang.com/contributors),
and 6,800 more from reference datasets.

<sub>[Quick tour](https://analog-canvas.tokenzhang.com/new) · [Connect an Agent](docs/agent/README.md) ·
[Windows preview](https://github.com/cascode-ai/analog-canvas/releases/download/desktop-preview-9f325996e025-18/analog-canvas-desktop-windows-x64-9f325996e025.zip) ·
[Documentation](docs/README.md) · [Contributing](#contributing) · [Cite](#citation)</sub>

</div>

## Goals

- **A shared Gallery.** People publish circuits, review each other's drawings and
  build on published work. Check revision rights before mirroring or AI training.
  Existing grants and dataset licenses remain in force
  ([usage policy](docs/specs/community-gallery.md#crawlers-ai-and-floods)).
- **A drawing is a circuit.** Connectivity, hierarchy and netlists come from
  what is drawn. A tidy drawing, a clean save or an exit code never establishes
  electrical correctness; that takes simulation and model evidence
  ([core invariants](docs/overall-product-plan.md#core-invariants)).
- **Textbook-quality figures.** Symbols and drawing style follow the Razavi
  reference, the single visual authority
  ([visual contract](docs/specs/razavi-visual-contract.md)), and SVG and PDF
  exports stay vector ([export](docs/specs/export.md)).
- **One edit model for people and Agents.** An authorized Agent changes a
  Project through MCP or HTTP with the same typed, revision-checked edits as
  the editor ([architecture](docs/overall-product-plan.md)).
- **Fit existing flows.** Import and export structural SPICE and Spectre
  ([compatibility](docs/user/spice-compatibility.md)), run the netlist with
  your own simulator and PDK, and bring circuits in from Virtuoso or send them
  to Virtuoso or Aether through [EDA plugins](docs/eda-import.md) that run
  outside Canvas ([plugins](docs/specs/plugins.md)).

## Start here

- **Explore or download circuits:**
  [browse the Gallery](https://analog-canvas.tokenzhang.com/), or download any
  public selection with one script and no account
  ([bulk download](docs/specs/community-gallery.md#crawlers-ai-and-floods)).
- **Design a circuit:** [open the editor](https://analog-canvas.tokenzhang.com/editor)
  to draw or import a netlist, build a hierarchy, check it, simulate SKY130 and IHP SG13G2
  with ngspice in your browser, and export figures or netlists. **Save** keeps
  the Project private; **Publish** shares it with the Gallery
  ([user guide](docs/user/getting-started.md)).
- **Check a device:** [search process releases](https://analog-canvas.tokenzhang.com/devices)
  for drawings, netlist calls, browser runs and measured agreement.
- **Connect an Agent:** click **Agent** in the editor and paste the connection
  message into an Agent that can run tools, such as Claude Code or Codex
  ([Agent guide](docs/agent/README.md)). Try [reusing an AC Testbench on a second
  SKY130 OTA](netlists/sky130-miller-ota/README.md). Agents and scripts can also draw
  without a browser from the [command line](docs/user/command-line.md).
- **Connect another tool:** [plugins](https://analog-canvas.tokenzhang.com/plugins)
  bring circuits in from Virtuoso, send them to Virtuoso or Aether, and connect
  other environments. They run outside Canvas; add, adopt or request one in the
  [plugins repository](https://github.com/cascode-ai/analog-canvas-plugins).
- **Work offline or in slides:** the unsigned Windows desktop preview needs no
  account ([setup](apps/desktop/README.md)), and the
  [PowerPoint add-in](apps/powerpoint/README.md) reopens an embedded Project
  from its slide.

## Run locally

With Node.js 24 or newer and pnpm 11.16.0 or newer, from the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm dev
```

Build verifies the public PDK archives. The
[process package contract](docs/specs/process-packages.md#build-and-release)
describes cache-only setup.

Open `/editor` at the printed local URL. The development server starts a local
Agent relay on first use, so **Agent** works without a separate Worker. The
relay runs workspace packages from their built `dist/` output: after pulling
package changes, rerun `pnpm build` and restart `pnpm dev`.

## Repository map

- `apps/`: the web editor with its Gallery and account surfaces (`editor/`),
  the MCP server (`mcp-server/`), the Windows desktop preview (`desktop/`) and
  the PowerPoint add-in (`powerpoint/`).
- `packages/`: the circuit model, Edit Engine, connectivity, components, SPICE
  and RNL interchange, export, simulation and the Agent contract. Which package
  owns each concern: [sources of truth](docs/overall-product-plan.md#sources-of-truth).
- `worker/`: the Cloudflare Worker and Durable Objects behind hosting, the
  Gallery, accounts, Cloud Projects and Agent relay sessions.
- `containers/`: ngspice startup policy and the China regional runtime
  (`canvas-cn/`).
- `netlists/`: one circuit per directory for the import corpus, simulation
  examples and Agent layout evaluation.
- `fixtures/`: test inputs and goldens, including the
  [Razavi visual reference](fixtures/visual-reference/razavi-reference-v1/).
- `scripts/`: build, generation, validation-gate, release and deployment
  tooling; `config/` holds the Gallery, validation-gate, MCP-distribution, PDK
  release and tool settings.
- `.agents/`: the original development skills.
- `docs/`: the documentation ([index](docs/README.md)), with the pinned
  [external sources](docs/references/README.md).

## Contributing

- Share a circuit or Testbench in the [Gallery](https://analog-canvas.tokenzhang.com/)
  or check a drawing in [Review](https://analog-canvas.tokenzhang.com/review).
- Change a built-in symbol or its electrical rules in the [Component Library](packages/components/README.md).
- Add a process device, model, Profile or independent qualification in [PDKs](https://github.com/cascode-ai/analog-canvas-pdks#contribute).
- Build or register an external integration with [Plugins](https://github.com/cascode-ai/analog-canvas-plugins/blob/main/CONTRIBUTING.md).
- For the editor, simulation engine, app integrations, docs or infrastructure,
  see the [Canvas development guide](docs/README.md#contributor-reading-order).

Reports, technical proposals, reproductions and independent checks need no code.
Use Issues in [Canvas](https://github.com/cascode-ai/analog-canvas/issues),
[PDKs](https://github.com/cascode-ai/analog-canvas-pdks/issues) or
[Plugins](https://github.com/cascode-ai/analog-canvas-plugins/issues).
Report bugs in registered plugins to their source repositories.
Small fixes can go straight to a PR. Discussing substantial changes first helps.
Agent-assisted work is welcome. Follow the relevant guide for evidence,
disclosure, licensing and safety.

Keep GitHub author and co-author credit for those who wrote the code.
Link reports, proposals, reproductions and reviews or thank their contributors by name.

## Contributors

### Circuit & Community Contributors

Thank you to everyone who shares circuits, fixes drawings or reviews public work.

<a href="https://analog-canvas.tokenzhang.com/contributors" target="_blank" rel="noopener noreferrer"><img src="https://analog-canvas.tokenzhang.com/contributors.svg" alt="This week’s Gallery contributors. Open the full directory."></a>

<a href="https://analog-canvas.tokenzhang.com/contributors" target="_blank" rel="noopener noreferrer">Browse all Gallery contributors</a>

Software contributors · [Canvas](https://github.com/cascode-ai/analog-canvas/graphs/contributors) ·
[PDKs](https://github.com/cascode-ai/analog-canvas-pdks/graphs/contributors) ·
[Plugins](https://github.com/cascode-ai/analog-canvas-plugins/graphs/contributors)

## License

See [licensing and reuse](docs/licensing.md) for the design exception, scheduled CC BY-SA 4.0 component data and MIT exchange material.

Copyright © 2026 Zengchun Chen and Zhishuai Zhang.

Except where otherwise noted, Analog Canvas is licensed under the
[GNU Affero General Public License v3.0 only](LICENSE.md)
(`AGPL-3.0-only`). Modified versions that are distributed or made available
for remote network interaction must provide their Corresponding Source under
the same license. Third-party dependencies, reference material, and assets
retain their respective copyright and license terms.

## Citation

If you use Analog Canvas in research, teaching, or another publication, cite:

> Zengchun Chen and Zhishuai Zhang. _Analog Canvas_. 2026.
> Available at: https://analog-canvas.tokenzhang.com/
> Source code: https://github.com/cascode-ai/analog-canvas

```bibtex
@software{chen2026analogcanvas,
  author = {Chen, Zengchun and Zhang, Zhishuai},
  title = {Analog Canvas},
  year = {2026},
  url = {https://analog-canvas.tokenzhang.com/},
  note = {Source code: https://github.com/cascode-ai/analog-canvas}
}
```
