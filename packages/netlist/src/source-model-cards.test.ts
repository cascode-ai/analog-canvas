import { convertNetlist, importSpiceSources } from "@icm/spice";
import { describe, expect, it } from "vitest";

import { createDesignNetlistExport } from "./export.js";

async function imported(text: string, path = "amp.sp") {
  const result = await importSpiceSources(
    [{ path, bytes: new TextEncoder().encode(text) }],
    path,
  );
  expect(result.successful, JSON.stringify(result.diagnostics)).toBe(true);
  return result.project!;
}

const printed = (
  project: Awaited<ReturnType<typeof imported>>,
  format: "spice" | "spectre",
) => {
  const result = createDesignNetlistExport(project, { format });
  if (result.status !== "ready")
    throw new Error(JSON.stringify(result.diagnostics));
  return result.file.text;
};

describe("the model cards of the imported files", () => {
  it("prints the cards the circuit calls, as the file wrote them", async () => {
    const project = await imported(
      [
        "* amp",
        ".model nch nmos level=1 vto=0.5",
        "+ kp=200u",
        ".model unused pmos level=1",
        ".lib corner",
        ".model nch nmos level=1 vto=0.9",
        ".endl",
        "M1 d g 0 0 nch w=1u l=1u",
        "R1 vdd d 1k",
        ".end",
        "",
      ].join("\n"),
    );
    const spice = printed(project, "spice");
    expect(spice).toContain(".model nch nmos level=1 vto=0.5\n+ kp=200u");
    // Only what the circuit calls, from the file's own level.
    expect(spice).not.toContain("unused");
    expect(spice).not.toContain("vto=0.9");
    // Spectre reads the card as SPICE, in a section of its own.
    expect(printed(project, "spectre")).toContain(
      "\nsimulator lang=spice\n.model nch nmos level=1 vto=0.5 kp=200u\nsimulator lang=spectre\n",
    );
  });

  it("prints each card once when its own netlist is read again", async () => {
    const text =
      "* amp\n.model nch nmos level=1\nM1 d g 0 0 nch w=1u l=1u\nR1 vdd d 1k\n.end\n";
    const again = await imported(printed(await imported(text), "spice"));
    expect(printed(again, "spice").match(/^\.model nch /gmu)).toHaveLength(1);
  });

  const macromodel = [
    "* macromodel",
    ".model DX D(IS=1E-15)",
    ".SUBCKT OPX in out vee",
    "R1 in out 2MEG",
    "D1 out vee DX",
    "Q1 out in vee QN",
    ".MODEL DX D(IS=1E-14",
    "+ N=2)",
    ".MODEL QN NPN(BF=200)",
    ".MODEL UNUSED PNP(BF=20)",
    ".ENDS",
    "X1 a b 0 OPX",
    "D2 a b DX",
    ".end",
    "",
  ].join("\n");

  it("prints a subcircuit's own cards inside its Cell", async () => {
    const text = printed(await imported(macromodel), "spice");
    const [, body, rest] = /(\.subckt OPX[\s\S]*?\.ends OPX)([\s\S]*)/u.exec(
      text,
    )!;
    expect(body).toContain(".MODEL DX D(IS=1E-14\n+ N=2)\n");
    expect(body).toContain(".MODEL QN NPN(BF=200)\n");
    expect(text).not.toContain("UNUSED");
    // The file's own card of that name serves the Cell that has none.
    expect(rest).toContain(".model DX D(IS=1E-15)");
    expect(rest).not.toContain("1E-14");
    // Read again, the netlist writes itself.
    expect(printed(await imported(text), "spice")).toContain(body);
  });

  it("prints them inside the Cell in Spectre", async () => {
    const text = printed(await imported(macromodel), "spectre");
    const body = /\nsubckt OPX[\s\S]*?\nends OPX/u.exec(text)![0];
    expect(body).toMatch(/\.MODEL DX D\(IS=1E-14 N=2\)/u);
    expect(body).toContain(".MODEL QN NPN(BF=200)");
  });

  it("draws each Cell's parts by the Cell's own cards", async () => {
    const project = await imported(
      [
        "* two scopes",
        ".subckt pull_down a b vss",
        ".model mx nmos level=1",
        "M1 a b vss vss mx W=1u L=1u",
        ".ends",
        ".subckt pull_up a b vdd",
        "M1 a b vdd vdd mx W=1u L=1u",
        ".model mx pmos level=1",
        ".ends",
        ".subckt neither a b c",
        "M1 a b c c mx W=1u L=1u",
        ".ends",
        "",
      ].join("\n"),
    );
    const mos = (name: string) =>
      project.documents
        .find((document) => document.name === name)!
        .instances.find((instance) => instance.reference === "M1")!;
    expect(mos("pull_down").symbolId).toBe("nmos");
    expect(mos("pull_up").symbolId).toBe("pmos");
    // No card of its own or of the file: no other Cell's says what it is.
    expect(["nmos", "pmos"]).not.toContain(mos("neither").symbolId);
    expect(mos("neither").importProvenance?.status).toBe("missing");
  });

  it("gives a Cell the file-level parameters its own cards read", async () => {
    const text = printed(
      await imported(
        "* t\n.param vt0=0.5\n.subckt inv a y vss\nM1 y a vss vss nch W=1u L=1u\n.model nch nmos level=1 vto={vt0}\n.ends\n",
      ),
      "spice",
    );
    expect(text).toContain(
      ".subckt inv a y vss params: vt0=0.5\n.model nch nmos level=1 vto={vt0}\n",
    );
  });

  it("keeps a native Spectre subcircuit's own model as written", async () => {
    const original =
      "simulator lang=spectre\nsubckt inv (a y vss)\nmodel nch bsim4 type=n \\\n  vth0=0.4\nM1 (y a vss vss) nch w=1u l=1u\nends inv\n";
    const read = convertNetlist({
      text: original,
      source: "spectre",
      target: "spice",
    });
    if (read.status !== "converted") throw new Error(JSON.stringify(read));
    const bytes = (text: string) => new TextEncoder().encode(text);
    const { project } = await importSpiceSources(
      [{ path: "inv.scs", bytes: bytes(read.text) }],
      "inv.scs",
      {},
      { originalSources: [{ path: "inv.scs", bytes: bytes(original) }] },
    );
    expect(printed(project!, "spectre")).toMatch(
      /subckt inv \(a y vss\)\nmodel nch bsim4 type=n \\\n {2}vth0=0\.4\nM1 /u,
    );
    expect(printed(project!, "spice")).toMatch(
      /\.subckt inv a y vss\n\.model nch nmos level=54 vth0=0\.4\nM1 /u,
    );
  });
});
