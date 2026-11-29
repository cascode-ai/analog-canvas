# Analog Canvas

Analog Canvas brings an open circuit gallery and a browser-based schematic
editor together. Explore and share analog circuits, draw hierarchical
schematics, and export vector figures or SPICE and Spectre netlists.

[Browse the Gallery](https://analog-canvas.tokenzhang.com/) ·
[Open the editor](https://analog-canvas.tokenzhang.com/editor)

## What you can do

- **Explore and share circuits.** Browse public schematics in the Gallery.
  In the web editor, Save keeps your Project private. Publish a circuit when
  you're ready to share it, or export a portable `.icproj.json` file.
- **Draw and reuse schematics.** Start with a blank sheet or import a structural
  SPICE or Spectre netlist together with its local include files. Place devices,
  wire their pins, and reuse a circuit as a [Cell](docs/user/schematic-hierarchy.md)
  in a larger design.
- **Export your design.** Use SVG or PDF for a vector figure in a paper or
  slide, or PNG for a raster image. Export the same circuit as a SPICE or
  Spectre netlist.
- **Prepare and run simulations.** Keep the Testbench and design Specs with
  the schematic. Run supported SKY130/ngspice experiments locally in your
  browser, or use the exported netlist with your own simulator and PDK.
  See the [simulation guide](docs/user/analog-simulation.md).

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

## Resources

- **Using Canvas** · [Getting started](docs/user/getting-started.md) ·
  [Command-line tools](docs/user/command-line.md) ·
  [MCP integration](docs/agent/README.md) · [PowerPoint add-in](apps/powerpoint/README.md)
- **Circuit data** · [SPICE and Spectre compatibility](docs/user/spice-compatibility.md) ·
  [Download Gallery circuits in bulk](docs/specs/community-gallery.md#crawlers-ai-and-floods).
  Circuits from reference datasets retain their source licenses.
- **Contributing** · [Development workflow](docs/development-workflow.md) ·
  [Repository instructions for agents](AGENTS.md) · [Documentation index](docs/README.md)

## License and citation

Copyright © 2026 Zengchun Chen and Zhishuai Zhang. Analog Canvas is licensed
under [AGPL-3.0-only](LICENSE.md). Third-party materials retain their respective
licenses.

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
