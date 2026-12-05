import { expect, it } from "vitest";
import { CURRENT_PROJECT_FILE_VERSION } from "@icm/project-protocol";
import { dividerProjectText } from "./gallery-simulation-checks.test-support";
import { environment, projectText } from "./gallery.test-support";
import { publicCard, refreshGalleryCards } from "./gallery-store-card";

it("fills historical cards past empty descriptions with a bounded drawing budget", () => {
  const { gallerySql: sql } = environment();
  const drawing = projectText("Fixture");
  const add = (id: string, description: string, shared = false) => {
    sql.exec(
      `INSERT INTO gallery_entries
      (id,name,author,description,created_at,schema_version,status,project_text,svg_text,public_simulation)
      VALUES (?,'Fixture','Author',?,'2026-01-01',?,'public',?,'<svg/>',?)`,
      id,
      description,
      CURRENT_PROJECT_FILE_VERSION,
      shared ? dividerProjectText("Fixture", "vmid > 0.4 unit=V") : drawing,
      Number(shared),
    );
  };
  for (let i = 0; i < 8; i++) add("a" + i, "A published drawing.");
  add("b0", "Gain 75 dB.");
  add("b1", "No RHP zero, no nulling resistor.");
  add("b2", "Shared testbench.", true);
  add("b3", "Gain 53 dB.");
  sql.exec("UPDATE gallery_card_cache SET pending=1");
  expect(refreshGalleryCards(sql, 2)).toBe(0);
  refreshGalleryCards(sql, 2, true);
  expect(publicCard(sql, "b0").card?.metrics).toEqual(["Gain 75 dB"]);
  expect(publicCard(sql, "b1").card?.feature).toBe(
    "No RHP zero or nulling resistor.",
  );
  expect(publicCard(sql, "b2")).toMatchObject({
    hasSimulationMaterials: true,
    card: { source: "target" },
  });
  expect(publicCard(sql, "b3").card).toBeUndefined();
  refreshGalleryCards(sql, 2, true);
  expect(publicCard(sql, "b3").card?.metrics).toEqual(["Gain 53 dB"]);
  expect(refreshGalleryCards(sql, 2, true)).toBe(0);
});
