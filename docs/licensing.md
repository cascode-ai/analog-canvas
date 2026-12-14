# Licensing and reuse

## Current terms

The application remains [AGPL-3.0-only](../LICENSE.md). Section 2 covers an
output only when its content constitutes a covered work. Using Canvas alone
does not make your design subject to the application license. Check the
rights in what the file contains, including embedded definitions, imported
sources, fonts and models. Preserve required upstream notices.

## Design exception v1

Copyright © 2026 Zengchun Chen and Zhishuai Zhang. The holders grant the
following additional permissions for their original material in the
[versioned schedule](licensing-schedule.md). Existing licenses remain
available. Third-party rights stay with their owners.

> For scheduled library geometry, text and definitions incorporated as needed
> in an individual design, the granting holder permits private, commercial and
> closed use, modification and distribution of the design and downstream
> modifications. This includes editable Projects, drawings, SPICE and Spectre
> netlists, SVG, PDF, PNG and EDA Source. No publication, library attribution
> within the design or sharing under the library license is required for
> those incorporated elements.

This excludes extracted catalogs, application code, third-party material
and any rights the granting holder does not control. Independent obligations
for other content continue to apply.

## Common questions

**Must I publish a private circuit?** Running Canvas to design your own
circuit does not by itself require publication. Check included content
before sharing the Project with others.

**Can I sell a closed design?** You can decide how to distribute your own
original material. For example, check the device artwork and embedded fonts
in a commercial PDF separately. The exception covers scheduled elements.

**Can a plugin collect every symbol by exporting a drawing?** A reusable
symbol table extracted from a Project is a collection even if the export
contains a single sheet. The design exception would not cover it.

## Official library v1

The repository default continues outside the schedule. This policy draws
on [KiCad's design exception](https://www.kicad.org/libraries/license/).

> For the scheduled records only, the named holders offer
> [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/legalcode.en)
> with the design exception above. Section 3's attribution and ShareAlike
> conditions do not apply to the covered elements in individual designs
> and their outputs. Extraction for reusable collections remains subject
> to the library terms.

A schematic using two placed transistors qualifies as a design. A plugin
shipping their reusable definitions would retain supplied credits, copyright,
license link, disclaimer and source information. A shared adaptation of
the collection would also identify changes, retain prior change indications
and use CC BY-SA 4.0 or another adapter license allowed by section 3(b).
Independent plugin code keeps its own terms. Keep the exception with the
covered records and identify any changes for which it is unavailable.

### Eligibility and contributions

- Start with a symbol ID in the [component index](../packages/components/catalog.json).
  Covered data include the geometry, pins, labels and declarative electrical
  fields in that ID's [definition](../packages/components/definitions).
  List each eligible JSON pointer, source revision, digest, author, authority,
  exclusions and required credit. No directory or whole file qualifies by name.
- Separately schedule generated projections including MCP built-in symbols,
  primitives and portable component definitions. Bind each to its source
  records, generator revision, additional inputs and output digest. Exclude
  generators, validators, implementation code and unscheduled inputs.
- Submit original work or document permission from every relevant holder
  for both terms, including the exception. Keep foreign artwork, reference
  material, models and Community contributions out unless separately cleared.
  Review changed bytes anew. Missing evidence leaves the record unscheduled.

### Plugin boundary

The same library terms follow the scheduled data in derived symbol and
component tables. A packaging author must match the source records and retain
the applicable notices. Additional primitives, mapping rules, imported
examples and provenance notes need their own authority. No license for an
entire plugin, foundry library or confidential input follows from this grant.

### Gallery overlap

An Open Circuit dedication covers the publisher's own selected material.
It cannot waive someone else's rights. Scheduled embedded components retain
the design exception inside that design. Extracting them as a library still
requires the library terms. Models, datasets and separately licensed files
keep their own terms even if published beside a CC0 drawing.

## Simulator distribution

The [browser credits](https://github.com/cascode-ai/analog-canvas-pdks/blob/main/processes/sky130/licenses/SKY130-NOTICE.txt)
and [Apache-2.0 text](../apps/editor/public/third-party/Apache-2.0.txt)
travel with the unmodified SKY130 assets. The upstream license governs
the complete pinned subtree, including its headerless parser example.
Keep applicable copyright and attribution notices, include the license,
carry relevant NOTICE material if supplied and mark modified files
prominently. Never present changed bytes as the pinned tree.

For ngspice, preserve [COPYING](../apps/editor/public/third-party/ngspice-COPYING.txt)
and review the exact modules linked into each build. The document's own
license differs from the software terms. For LGPL-covered portions supply
the applicable license and source, permit debugging of modifications and
provide the materials needed to rebuild and relink or replace the library
under the applicable license option. Keep the [release 46](../apps/editor/public/third-party/ngspice-46.tar.gz)
and [OSDI](../apps/editor/public/third-party/ngspice-osdi.tar.gz) sources
beside the binaries. The browser credits link the patch and rebuild recipes.

Offline operators must obtain authorized matching dependencies separately.
Keep [IHP notices](https://github.com/cascode-ai/analog-canvas-pdks/blob/main/processes/sg13g2/licenses/ihp-sg13g2-NOTICE.txt)
and model-specific terms separate. A commercial PDK reference conveys no
right to distribute its files.

## Exchange and developer material

Plugin authors should use [released MCP assets](https://github.com/cascode-ai/analog-canvas/releases/tag/mcp-v0.17.163).
Match each file against that release's SHA256SUMS.txt, check the supported
read and write versions in [interfaces.json](../apps/mcp-server/interfaces.json)
and run the matching golden cases before exchanging data. Compatibility
does not establish permission. Obtain assets separately under current terms.

See the [exchange schedule](licensing-schedule.md#exchange-records) for the declaration and v2 and v3 schemas and examples in this release.

Review the standalone [Spec v1 grammar](agent/simulation-specs.md#grammar)
and SDK request examples separately. Candidates in [common-source](user/examples/common-source/)
are place, wire and labels JSON. In [divider-cell](user/examples/divider-cell/)
they are the six numbered JSON requests. Preserve any existing template or
plugin license. The MCP plot template and Agent Kit runtime are implementation.

The holders license their original declarations and fixture expression
in the [nine scheduled files](licensing-schedule.md#exchange-records) under
the [MIT notice](licensing-schedule.md#mit-license). Carry that notice with
copies or substantial portions. Exclude implementation code, parsers,
validators, third-party data, embedded library records and user payloads.
Review mixed fixtures separately. Other examples and grammar remain outside
the schedule.
