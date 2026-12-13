# EDA Tools

Check [exchange material and permissions](licensing.md#exchange-and-developer-material) before bundling fixtures.

Plugins that run outside Canvas bring circuits in from Virtuoso and send them
to Virtuoso or Aether.
[cascode-ai/analog-canvas-plugins](https://github.com/cascode-ai/analog-canvas-plugins)
lists them, and each plugin's README says how to install and use it. The
site's [plugin page](https://analog-canvas.tokenzhang.com/plugins) shows
Canvas's copy of that list ([plugins](specs/plugins.md)).

| Direction         | Plugin                                                                                                         | Canvas file                                           |
| ----------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Virtuoso → Canvas | [virtuoso-to-canvas](https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/virtuoso-to-canvas) | Writes a [Project file](specs/project-file-format.md) |
| Virtuoso → Canvas | [rnl-virtuoso](https://github.com/rich-netlist/rnl-virtuoso)                                                   | Writes [RNL](specs/rnl-interchange.md)                |
| Canvas → Virtuoso | [canvas-to-virtuoso](https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/canvas-to-virtuoso) | Reads [eda-source](specs/eda-source.md)               |
| Canvas → Aether   | [canvas-to-aether](https://github.com/cascode-ai/analog-canvas-plugins/tree/main/plugins/canvas-to-aether)     | Reads [eda-source](specs/eda-source.md)               |
