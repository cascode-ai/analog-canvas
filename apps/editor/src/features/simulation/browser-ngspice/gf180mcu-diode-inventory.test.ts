import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { reviewedExternalBindingForMaster } from "@icm/devices";
import conditions from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/diode-conditions.json";
import inventory from "../../../../../../packages/devices/src/processes/installed/qualification/netlists/gf180mcu/diode-inventory.json";
import profile from "../../../../../../packages/devices/src/processes/installed/profiles/gf180mcu/profile.json";

it("reconciles every native D model declaration and every Profile section", () => {
  const files = new URL(
    "../../../../../../packages/devices/src/processes/installed/models/gf180mcu/",
    import.meta.url,
  );
  for (const [name, expected] of Object.entries(conditions.cards)) {
    const input = readFileSync(new URL(name, files));
    expect(createHash("sha256").update(input).digest("hex"), name).toBe(
      expected,
    );
  }
  const publicModels = [];
  const internalModels = [];
  const card = readFileSync(new URL(inventory.modelCard, files), "utf8");
  let section = "";
  const wrappers: string[] = [];
  for (const [index, line] of card.split(/\r?\n/).entries()) {
    const [statement = "", name, type] = line.trim().split(/\s+/);
    switch (statement.toLowerCase()) {
      case ".lib":
        if (type === undefined) section = name!;
        break;
      case ".subckt":
        wrappers.push(name!);
        break;
      case ".ends":
        wrappers.pop();
        break;
      case ".model":
        if (type?.toLowerCase() !== "d") break;
        if (wrappers.length)
          internalModels.push({
            name,
            line: index + 1,
            section,
            wrapper: wrappers.at(-1),
          });
        else publicModels.push({ master: name, line: index + 1, section });
        break;
    }
  }
  expect(publicModels).toEqual(inventory.public);
  expect(publicModels.map(({ master }) => master).sort()).toEqual(
    [...conditions.masters].sort(),
  );
  expect(internalModels).toEqual(
    inventory.internal
      .flatMap(({ name, declarations }) =>
        declarations.map((declaration) => ({ name, ...declaration })),
      )
      .sort((a, b) => a.line - b.line),
  );
  for (const { name } of inventory.internal)
    if (!conditions.masters.includes(name))
      expect(reviewedExternalBindingForMaster(name)).toBeUndefined();

  const adapter = readFileSync(new URL("gf180mcu.lib.spice", files), "utf8");
  for (const section of profile.models.library.sections) {
    const boundary = new RegExp(
      "^\\.lib " + section + "\\r?\\n([\\s\\S]*?)^\\.endl " + section + "$",
      "m",
    );
    const contents = adapter.match(boundary)?.[1];
    expect(contents, section).toBeDefined();
    const matches = [
      ...contents!.matchAll(/\.lib ['"]sm141064\.spice['"] (diode_\w+)/g),
    ];
    const expected = conditions.corners.includes(section)
      ? section
      : "diode_typical";
    expect(
      matches.map((match) => match[1]),
      section,
    ).toEqual([expected]);
    expect(
      contents!.match(/\.include ["']design\.spice["']/g),
      section,
    ).toHaveLength(1);
  }
  for (const master of conditions.masters) {
    expect(
      profile.qualifiedScope.devices.filter((item) => item === master),
    ).toHaveLength(1);
    const references = profile.browser.references.filter(
      (reference) => reference.master === master,
    );
    expect(references).toHaveLength(1);
    expect(references[0]).toMatchObject({
      analyses: ["dc", "ac"],
      corners: conditions.corners,
    });
  }
});
