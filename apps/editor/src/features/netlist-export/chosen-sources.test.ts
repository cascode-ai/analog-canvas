import { describe, expect, it } from "vitest";

import { readChosenSources } from "./chosen-sources";
import { importNetlistSources } from "./netlist-source-import";

/** Files as a picker gives them: bare names, or paths below a chosen folder. */
function chosen(files: Record<string, string>, folder = false): File[] {
  return Object.entries(files).map(([path, text]) => {
    const file = new File([text], path.split("/").at(-1)!);
    if (folder)
      Object.defineProperty(file, "webkitRelativePath", { value: path });
    return file;
  });
}

async function imported(files: File[], entry?: string) {
  const { entries, inputsOf } = await readChosenSources(files);
  const path = entry ?? entries[0]!;
  const inputs = await inputsOf(path);
  const result = await importNetlistSources(inputs, path, {
    compileOptions: { includeRoot: "workspace" },
  });
  return {
    entries,
    read: inputs.map((input) => input.path),
    parts:
      result.status === "imported"
        ? result.project.documents
            .flatMap(({ instances }) =>
              instances.flatMap(({ reference, importProvenance }) =>
                importProvenance ? [reference] : [],
              ),
            )
            .sort()
        : result.diagnostics.map(({ message }) => message),
  };
}

const opamp = ".subckt opamp a b\nR1 a b 1k\n.ends\n";

describe("chosen netlist files", () => {
  it("takes a netlist under each suffix SPICE tools give one", async () => {
    for (const suffix of ["cir", "ckt", "sp", "spi", "net", "cdl"])
      expect(
        (await readChosenSources(chosen({ [`top.${suffix}`]: opamp }))).entries,
      ).toEqual([`top.${suffix}`]);
    expect(
      (await readChosenSources(chosen({ "notes.txt": opamp }))).entries,
    ).toEqual([]);
  });

  it("takes the netlist no other chosen file includes", async () => {
    const { entries, parts } = await imported(
      chosen({
        "opamp.sp": opamp,
        "tb.sp": "* tb\n.include opamp.sp\nX1 a 0 opamp\nV1 a 0 1\n",
      }),
    );
    expect(entries).toEqual(["tb.sp"]);
    expect(parts).toEqual(expect.arrayContaining(["R1", "V1", "X1"]));
  });

  it.each(["models/opamp.sp", "../lib/opamp.sp"])(
    "finds %s among files picked without their folders",
    async (path) => {
      const { parts } = await imported(
        chosen({
          "tb.cir": `* tb\n.include "${path}"\nX1 a 0 opamp\nV1 a 0 1\n`,
          "opamp.sp": opamp,
        }),
      );
      expect(parts).toEqual(expect.arrayContaining(["R1", "V1", "X1"]));
    },
  );

  it("reads from a folder only what the circuit reaches", async () => {
    const { entries, read, parts } = await imported(
      chosen(
        {
          "deck/sim/tb.sp": "* tb\n.include ../lib/opamp.inc\nX1 a 0 opamp\n",
          "deck/lib/opamp.inc": opamp,
          "deck/old/opamp.inc": opamp.replace("1k", "9k"),
          "deck/notes.pdf": "%PDF",
        },
        true,
      ),
    );
    expect(entries).toEqual(["deck/sim/tb.sp"]);
    expect(read).toEqual(["deck/sim/tb.sp", "deck/lib/opamp.inc"]);
    expect(parts).toEqual(expect.arrayContaining(["R1", "X1"]));
  });

  it("names the files it cannot choose between", async () => {
    const { parts } = await imported(
      chosen(
        {
          "deck/tb.sp": "* tb\n.include models.inc\nR1 a 0 1\n",
          "deck/tt/models.inc": "* tt\n",
          "deck/ss/models.inc": "* ss\n",
        },
        true,
      ),
    );
    expect(parts.join()).toContain("deck/tt/models.inc, deck/ss/models.inc");
  });

  it("leaves two circuits for the reader to choose from", async () => {
    const files = chosen({ "a.sp": opamp, "b.sp": opamp, "c.inc": "* c\n" });
    expect((await readChosenSources(files)).entries).toEqual(["a.sp", "b.sp"]);
  });
});
