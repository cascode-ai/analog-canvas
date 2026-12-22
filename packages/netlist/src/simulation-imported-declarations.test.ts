import { importSpiceSources } from "@icm/spice";
import { describe, expect, it } from "vitest";

import { createDesignNetlistExport } from "./export.js";
import { compileNgspiceSourceSimulation } from "./simulation-source-ngspice.js";
import { createSimulationStarter } from "./simulation-starter.js";

async function experiment(text: string) {
  const imported = await importSpiceSources(
    [{ path: "amp.sp", bytes: new TextEncoder().encode(text) }],
    "amp.sp",
  );
  const project = imported.project!;
  const starter = createSimulationStarter(project, {
    id: "experiment",
    name: "Experiment",
    profileId: "test",
    documentId: project.topDocumentId,
    engine: "ngspice",
    mode: "dut",
  });
  if (!starter.ok) throw new Error(starter.message);
  const { folder } = starter;
  return {
    folder,
    circuit() {
      const compiled = compileNgspiceSourceSimulation(project, folder);
      if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
      return compiled.generated[0]!.text;
    },
    exported() {
      const result = createDesignNetlistExport(project, { format: "spice" });
      if (result.status !== "ready") throw new Error("blocked");
      return result.file.text;
    },
    author(line: string) {
      const entry = folder.input.files.find(
        (file) => file.path === folder.input.entry,
      )!;
      entry.text = entry.text.replace(".control", `${line}\n.control`);
    },
  };
}

const declarations = (text: string) =>
  text
    .split("\n")
    .filter((line) => /^\.(?:model|func)\b/iu.test(line))
    .sort();

const amp = `* amp
.func par(x,y) {x*y/(x+y)}
.model nch nmos level=1 vto=0.5
.model unused pmos level=1
.subckt amp in out vdd vss
.model pch pmos level=1 vto=-0.5
M1 out in vss vss nch w=1u l=1u
M2 out in vdd vdd pch w=2u l=1u
R1 out vss {par(1k,2k)}
.ends amp
`;

describe("the imported files' declarations in a run", () => {
  it("carries the cards and functions the exported netlist prints", async () => {
    const { circuit, exported } = await experiment(amp);
    expect(declarations(circuit())).toEqual([
      ".func par(x,y) {x*y/(x+y)}",
      ".model nch nmos level=1 vto=0.5",
      ".model pch pmos level=1 vto=-0.5",
    ]);
    expect(declarations(circuit())).toEqual(declarations(exported()));
  });

  it("leaves out what the experiment's own files define", async () => {
    const run = await experiment(amp);
    run.author(".model nch nmos level=1 vto=0.9");
    run.author(".model pch pmos level=1 vto=-0.9");
    run.author(".func par(x,y) {x}");
    expect(declarations(run.circuit())).toEqual([]);
  });

  it("keeps a PDK's meaning of its device names", async () => {
    const run = await experiment(
      `* d
.model sky130_fd_pr__diode_pw2nd_05v5 d is=1e-9
.model other d is=1e-9
.subckt top a c
D1 a c sky130_fd_pr__diode_pw2nd_05v5
D2 a c other
.ends top
`,
    );
    expect(declarations(run.circuit())).toEqual([".model other d is=1e-9"]);
  });

  it("changes nothing for a circuit without its own cards", async () => {
    const run = await experiment(
      "* rc\n.subckt rc a b\nR1 a b 1k\nC1 b 0 1p\n.ends rc\n",
    );
    expect(run.circuit()).not.toContain("imported files");
  });
});
