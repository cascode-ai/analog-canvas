# Analog Canvas

Analog Canvas brings an open circuit gallery and a browser-based schematic
editor together. Explore and share analog circuits, draw hierarchical
schematics, and export vector figures or SPICE and Spectre netlists.

[Browse the Gallery](https://analog-canvas.tokenzhang.com/) ·
[Open the editor](https://analog-canvas.tokenzhang.com/editor)

## Gallery

Search community circuits and reference datasets by name, source, tag or part
count. Filter for circuits that export a netlist, or share the filtered Gallery URL.
In the web editor, **Save** updates your private Cloud Project. **Publish** shares
a circuit with the Gallery. Export `.icproj.json` to keep a portable copy.

From a checkout, download three public circuits that export netlists (Node.js 18+
and no account required):

```sh
node scripts/gallery-download.mjs gallery-sample --netlistable 1 --max 3
```

`gallery-sample/index.json` lists the matches. Each `entries/<id>.json` contains
the circuit metadata and the public Project in `projectText`. Use `--url` with a
filtered Gallery link to download that selection. Circuits from reference datasets
retain their source licenses. [Bulk download and dataset formats](docs/specs/community-gallery.md#crawlers-ai-and-floods)

## Editor

- **Import and wire.** Open a structural SPICE (`.cir`, `.sp`, `.spi`) or Spectre
  (`.scs`) netlist with its local includes. Place imported devices from the
  Placement Tray. Press `W` to wire pins: crossing a wire leaves the nets
  separate, ending on it creates a junction. [Import compatibility](docs/user/spice-compatibility.md)
- **Build hierarchy.** Give a Cell its own pins, place it as a block in a parent
  schematic, and open the child to edit its circuit. [Schematic hierarchy](docs/user/schematic-hierarchy.md)
- **Check and export.** **Check and Save** reports electrical and visual issues.
  Export the drawing as vector SVG/PDF or 3× PNG, copy a selection as SVG/PNG,
  or export the circuit as a structural SPICE or Spectre netlist. [Editor guide](docs/user/getting-started.md)
- **Simulate.** Keep testbench sources and Specs alongside the Cell. Run supported
  SKY130 experiments with ngspice in the browser, or run the exported netlist
  with your simulator and PDK. [Testbench and simulation](docs/user/analog-simulation.md)

## Run locally

From the repository root, with Node.js 24 or newer and pnpm 11.16.0 or newer, run:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm dev
```

Open `/editor` at the local URL printed by the development server.
Rebuild after pulling workspace package changes.

For offline use on Windows, download the unsigned
[desktop preview](https://github.com/cascode-ai/analog-canvas/releases/tag/desktop-preview-fac7d7612a2b-15)
and follow the [desktop setup instructions](apps/desktop/README.md).

## Tools and development

- [CLI](docs/user/command-line.md) draws and exports SVG, PNG and netlists from a
  local Project. [MCP](docs/agent/README.md) connects tools to an authorized
  editing session. The [PowerPoint add-in](apps/powerpoint/README.md) reopens an
  embedded Project from its slide.
- [Development workflow](docs/development-workflow.md) · [Repository instructions](AGENTS.md) ·
  [Documentation index](docs/README.md)

## License

Copyright © 2026 Zengchun Chen and Zhishuai Zhang.

Except where otherwise noted, Analog Canvas is licensed under the
[GNU Affero General Public License v3.0 only](LICENSE.md)
(`AGPL-3.0-only`). Modified versions that are distributed or made available
for remote network interaction must provide their Corresponding Source under
the same license. Third-party dependencies, reference material, and assets
retain their respective copyright and license terms.

## Citation

<details>
<summary>Cite Analog Canvas (BibTeX)</summary>

```bibtex
@software{chen2026analogcanvas,
  author = {Chen, Zengchun and Zhang, Zhishuai},
  title = {Analog Canvas},
  year = {2026},
  url = {https://analog-canvas.tokenzhang.com/},
  note = {Source code: https://github.com/cascode-ai/analog-canvas}
}
```

</details>
