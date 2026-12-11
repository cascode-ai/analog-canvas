# Formal Export

Status: `accepted`

Primary owners: `packages/render-svg`, `packages/exporters`

Every export starts from one validated `SchematicDocument`, one symbol
resolver and the formal SVG scene ([visual language](visual-language.md)),
using resolved route geometry. Overlays, hit targets, selection decoration, flightlines
and diagnostics never enter a formal artifact.

| Format | Derivation                   | Media type        |
| ------ | ---------------------------- | ----------------- |
| SVG    | canonical formal scene       | `image/svg+xml`   |
| PNG    | bounded raster of that scene | `image/png`       |
| PDF    | vector paths and text        | `application/pdf` |

## Rules

- The SVG viewBox is the page bound. All formats share one normalized base
  filename. The File menu offers quick export of the current Cell and export
  options for format, white, transparent or Document background, nonnegative
  margin in drawing units, and current Cell or selected objects. A selection
  includes owned labels and No Connect marks and includes Routes by selection.
- Quick PNG uses a white underlay and targets 3×. Editor and Agent file
  downloads fit both sides to 16,384 pixels and the total to 64 million
  pixels by reducing oversized drawings uniformly before rendering. The
  editor reports the actual dimensions. MCP `export_file` returns the
  dimensions and forwards resize warnings. The File resource independently
  enforces its encoded byte limit and names it when PNG exceeds it.
- PNG options preview the output from a width in pixels, scale, or DPI.
  DPI uses 96 drawing units per inch and records the closest representable
  density in the PNG. An oversized explicit size presents the fitted size as
  a distinct export action. A fitted DPI export previews and records its
  reduced density.
  Local PNG measures the ink and renders the fitted viewport with one Resvg
  instance. Browser printing fits the complete current Cell to the print area.
- Browser and headless PDF convert the formal SVG into paths and text.
  Browser conversion expands remaining CSS overlines into bar geometry and
  normalizes relative text positioning in a temporary clone. A page exceeding
  200 inches on an axis or a conversion failure is reported. Local MCP
  exposes PDF through `export_file`.
- Fonts: pinned Metropolis (approximating the references' Proxima Nova), its
  Greek **ICM Greek** (DejaVu Sans's Greek drawn to Metropolis's cap height,
  x height, depth and stem weight, with upright slender Razavi Phi for
  `Φ`/`φ`/`ϕ`; served as Metropolis for U+0370–03FF) and
  DejaVu Sans for math, subset to WOFF2 in `packages/exporters/fonts/`
  with advance/ink tables from `scripts/generate-schematic-fonts.mjs`; the
  round-period face stays first for full stops. Canvas, browser PNG and Node
  raster use these glyphs (Node via composite faces that keep weight and
  slant across mixed runs). Browser PNG inlines the faces (an SVG image loads
  no external font), falling back to system faces if unreadable. A
  downloaded SVG embeds a HarfBuzz subset per used weight and slant.
  Metropolis uses **ICM Schematic** with Metropolis line metrics. Serif,
  Sans and Latin Modern embed their own face with its original metrics and
  keep the declared fallbacks. The Worker embeds **ICM Schematic** in
  Metropolis Gallery previews once per revision (its CSP allows `font-src data:`).
- A Document's `presentation.textFace` sets every text in another face
  instead, everywhere above. Each is served as renamed subsets (an OFL Reserved
  Font Name or the GUST Font License's renaming request), measured from its
  own tables:

  | `textFace`       | Face (metrics)                     | Served as      | PDF embeds                        |
  | ---------------- | ---------------------------------- | -------------- | --------------------------------- |
  | `"serif"`        | Liberation Serif (Times New Roman) | **ICM Serif**  | Liberation Serif                  |
  | `"sans"`         | Liberation Sans (Arial)            | **ICM Sans**   | Liberation Sans                   |
  | `"latin-modern"` | Latin Modern Roman 10 (LaTeX)      | **ICM Modern** | ICM Modern as TrueType (from CFF) |

  The formal SVG root carries `data-text-face="<textFace>"` and names the
  face's stack (served name, original name, metric twin such as Times New
  Roman or Arial, DejaVu Sans); PNG inlines that face and DejaVu only; Node
  raster uses the PDF's files, so there a Latin Modern run holding a glyph
  the face lacks (lowercase Greek) draws whole in a fallback face. No round
  period. One face per Document; Metropolis stays the default.

- PDF selects the Document face or a fallback per glyph and embeds the weight
  and slant used. The browser shares in-flight and successful font reads by
  URL and subsets the used glyphs per face with HarfBuzz. It loads the original
  faces to measure the conversion and removes them
  afterwards. CJK uses Noto Sans SC Regular and Bold with their oblique
  derivatives, split by code point and loaded only when needed. A missing
  required face fails export. A character outside the available faces takes
  a blank of approximately its width. The editor status and opted-in Agent
  warnings name these omissions and point to SVG or PNG. An Agent client
  without `includeWarnings` gets a refusal naming the omissions. Invisible
  code points are omitted from the notice.
- Canonical SVG resolves scripts to numeric font sizes and explicit baseline
  displacement, and the next visible run restores the parent baseline; never
  `baseline-shift` or percentage `font-size` (Office-class importers mishandle
  them).

## Validation

- SVG viewBox parses to valid bounds; formal SVG has no editor-only layers,
  no `baseline-shift` or percentage `font-size`, and restores baselines after
  scripts.
- PNG signature and dimensions match the planned scale or bounded fit.
  Explicit DPI exports record the nearest PNG density to their preview.
- PDF reopens with one page at the SVG bounds in points, path operators and
  selectable text using embedded fonts. The rendered page matches the SVG
  fixture, including displaced rich-text baselines.
