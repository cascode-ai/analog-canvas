// Run only through the local census CLI. Ordinary tests use synthetic Projects.
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { NETLIST_MARK_RULE_VERSION } from "@icm/netlist";
import { it } from "vitest";

import {
  measureGalleryDrawing,
  type CheckGroup,
  type Drawing,
  type Measurement,
} from "./gallery-measurement";

it("measures every drawing in the declared Gallery scope", async () => {
  if (process.env.CI) throw new Error("Private Gallery census is local only");
  const input = process.env.ICM_GALLERY_CENSUS_INPUT;
  const output = process.env.ICM_GALLERY_CENSUS_OUTPUT;
  if (!input || !output)
    throw new Error("Run the census through pnpm gallery:census");
  const { backup, ids, checks, status } = JSON.parse(
    readFileSync(input, "utf8"),
  ) as {
    backup: string;
    ids: string[];
    checks: CheckGroup[];
    status: "public" | "all";
  };
  const groups = new Set(checks);
  const database = new DatabaseSync(backup, { readOnly: true });
  const entries: Measurement[] = [];
  try {
    const get = database.prepare(
      "SELECT id, name, project_text FROM gallery_entries WHERE id = ?" +
        (status === "public" ? " AND status = 'public'" : ""),
    );
    for (const [index, id] of ids.entries()) {
      const drawing = get.get(id) as Drawing | undefined;
      if (!drawing)
        throw new Error("A selected drawing disappeared from the snapshot");
      entries.push(await measureGalleryDrawing(drawing, groups));
      if ((index + 1) % 100 === 0)
        console.log("Gallery census: " + (index + 1) + "/" + ids.length);
    }
  } finally {
    database.close();
  }
  writeFileSync(
    output,
    JSON.stringify({
      netlistMarkRuleVersion: groups.has("netlist")
        ? NETLIST_MARK_RULE_VERSION
        : undefined,
      entries,
    }),
    { mode: 0o600, flag: "wx" },
  );
}, 3_600_000);
