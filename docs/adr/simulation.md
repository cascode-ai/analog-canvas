# Simulation Architecture

Status: `accepted`
Owners: `packages/netlist`, `packages/simulation-service`, `packages/spice-run`, `apps/editor`

Authoring, compilation, execution and results stay separate
([simulation](../specs/simulation.md),
[execution](../specs/simulation-execution.md),
[results](../specs/simulation-results.md)).

- Source folders keep the author's experiment; Canvas-bound values stay circuit
  facts; results never write back into the circuit.
- Shared preparation gives human and Agent runs one meaning.
- No hosted simulation server is operated: both the Simulation panel and
  connected Agents run advertised [Profiles](../specs/simulation-execution.md#in-browser-execution)
  locally in the browser's pinned ngspice WebAssembly runtime. Export a SPICE
  or Spectre netlist for execution with another simulator or PDK.
- Missing data stays missing in plots and verdicts.
