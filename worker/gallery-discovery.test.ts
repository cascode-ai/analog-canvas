import ota from "../fixtures/netlists/native-ota/source.icproj.json";
import { GalleryDO } from "./index";
import { refreshGalleryCardsForStores } from "./gallery-maintenance";
import { expect, it } from "vitest";
import {
  CURRENT_PROJECT_FILE_VERSION,
  parseProject,
  serializeProject,
} from "@icm/project-protocol";
import {
  adminOf,
  ownerAccountOf,
  rejectOne,
  environment,
  ORIGIN,
  route,
  submitOne,
  type Harness,
} from "./gallery.test-support";
import { dividerProjectText } from "./gallery-simulation-checks.test-support";

async function list(env: Harness, query: string, cookie = "") {
  const response = await route(
    env,
    new Request(ORIGIN + "/api/gallery?tier=all&" + query, {
      headers: { cookie },
    }),
  );
  expect(response.status).toBe(200);
  return response.json();
}

it("discovers a configured OTA across fields before any run, without fuzzy part numbers or inactive statements", async () => {
  const env = environment();
  const project = parseProject(dividerProjectText("OTA", "vmid > 0.4"));
  const input = project.simulationFolders[0]!.input;
  input.files.find((f) => f.path === input.entry)!.text = `OTA
.include "circuit.spice"
* .tran 1n 10n
.if (0)
.dc V1 0 1 0.5
.meas dc inactive find v(mid) at=1
.endif
.tran 1n
.meas ac bogus nonsense
.control
ac dec 10 1 100meg
meas ac measure_AC_UGF find v(mid) at=1
if 0
dc V1 0 1 0.1
meas dc hidden find v(mid) at=1
end
.endc
.end
.noise v(out) v1 dec 10 1 10k`;
  const id = await submitOne(env, "OTA", {
    text: serializeProject(project),
    publicSimulation: true,
  });
  await submitOne(env, "sky130 OTA AC UGF vacuum", {
    text: dividerProjectText("Other", "vmid > 0.4"),
    publicSimulation: false,
  });
  const result = await list(
    env,
    "q=sky130+OTA+ac+ugf&fields=process,name,analyses,measurements",
  );
  expect(result.entries.find((e: { id: string }) => e.id === id)).toMatchObject(
    {
      process: ["sky130"],
      devices: ["resistor", "voltage-source"],
      analyses: ["ac"],
      measurements: ["measure_AC_UGF"],
    },
  );
  expect(await list(env, "q=sky130+OTA+ac+ugf")).toMatchObject({ total: 2 });
  expect(
    await list(env, "q=sky130+ac+ugf&fields=process,analyses,measurements"),
  ).toMatchObject({ total: 1, entries: [{ id }] });
  for (const q of [
    "sky131",
    "vac",
    "mid",
    "hidden",
    "dc",
    "tran",
    "noise",
    "ac_ug",
  ]) {
    expect(
      await list(
        env,
        "q=" + q + "&fields=process,devices,analyses,measurements",
      ),
    ).toMatchObject({ total: 0 });
  }
});

it("indexes the bound child once and removes stale facts through edits, visibility changes and withdrawal", async () => {
  const env = environment();
  const cookie = await adminOf(env);
  const name = "Five transistor OTA";
  const text = serializeProject(parseProject(JSON.stringify(ota)));
  const id = await submitOne(env, name, {
    cookie,
    text,
    publicSimulation: false,
  });
  const device = "fields=devices&q=nfet_01v8";
  const page = await list(env, device);
  expect(page.total).toBe(1);
  expect(
    page.entries[0].devices.filter((name: string) =>
      name.endsWith("nfet_01v8"),
    ),
  ).toHaveLength(1);
  expect(page.entries[0].process).toEqual(["sky130"]);
  expect(await list(env, "fields=devices&q=nfet_01v9")).toMatchObject({
    total: 0,
  });
  const write = async (projectText: string, publicSimulation: boolean) => {
    const response = await route(
      env,
      new Request(ORIGIN + "/api/gallery/" + id, {
        method: "PUT",
        headers: { origin: ORIGIN, cookie, "content-type": "application/json" },
        body: JSON.stringify({
          name,
          description: "d",
          projectText,
          publicSimulation,
        }),
      }),
    );
    expect(response.status).toBe(200);
  };
  const test = dividerProjectText(name, "vmid > 0.4");
  await write(test, true);
  expect(await list(env, device)).toMatchObject({ total: 0 });
  const q = "fields=measurements&q=vmid";
  expect(await list(env, q)).toMatchObject({ total: 1 });
  for (const hiddenReadings of [["VMID"], [], "all", []]) {
    const response = await route(
      env,
      new Request(ORIGIN + "/api/gallery/" + id + "/presentation", {
        method: "PATCH",
        headers: { origin: ORIGIN, cookie, "content-type": "application/json" },
        body: JSON.stringify({ hiddenReadings }),
      }),
    );
    expect(response.status).toBe(200);
    expect((await list(env, q)).total).toBe(hiddenReadings.length ? 0 : 1);
  }
  await write(test.replaceAll("vmid", "output_mid"), true);
  expect((await list(env, q)).total).toBe(0);
  await write(test, false);
  for (const reader of ["", cookie, await ownerAccountOf(env)]) {
    expect(
      await list(env, "fields=process,measurements,analyses&q=sky130", reader),
    ).toMatchObject({ total: 0, nextCursor: null });
    expect(await list(env, "fields=devices&q=resistor", reader)).toMatchObject({
      total: 1,
      entries: [{ id, measurements: [], analyses: [], process: [] }],
    });
  }
  await rejectOne(env, id, "Withdraw");
  expect(await list(env, "fields=devices&q=resistor")).toMatchObject({
    total: 0,
    nextCursor: null,
  });
});

it("indexes only applicable public measurements even without a directive", async () => {
  const env = environment();
  const sql = env.gallerySql;
  const text = dividerProjectText("Divider", "vmid > 0.4");
  for (const [id, rule, shared] of [
    ["current", 1, 1],
    ["obsolete", 0, 1],
    ["private", 1, 0],
  ] as const) {
    sql.exec(
      `INSERT INTO gallery_entries(id,name,author,description,created_at,schema_version,status,project_text,svg_text,public_simulation,simulation_check_json)
    VALUES (?, 'Divider','Author','','2026-01-01',?,'public',?,'<svg/>',?,?)`,
      id,
      CURRENT_PROJECT_FILE_VERSION,
      text,
      shared,
      JSON.stringify({
        rule,
        origin: "local",
        status: "pass",
        folders: [
          {
            name: "Divider DC",
            status: "pass",
            specs: [],
            execution: { measurements: [{ name: "AC_FromReport", value: 4 }] },
          },
        ],
      }),
    );
  }
  await refreshGalleryCardsForStores(env);
  expect(
    await list(
      env,
      "fields=measurements&q=fromreport",
      await ownerAccountOf(env),
    ),
  ).toMatchObject({
    total: 1,
    entries: [{ id: "current", measurements: ["AC_FromReport", "vmid"] }],
  });
});

it("fills historical entries in batches and stays current after a restart", async () => {
  const env = environment();
  const sql = env.gallerySql;
  sql.exec(
    `WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM copies WHERE n<70)
 INSERT INTO gallery_entries(id,name,author,description,created_at,schema_version,status,project_text,svg_text,public_simulation)
 SELECT 'old-'||n,'Divider','Author','','2026-01-01',?,'public',?,'<svg/>',1 FROM copies`,
    CURRENT_PROJECT_FILE_VERSION,
    dividerProjectText("Divider", "vmid > 0.4"),
  );
  sql.exec("DROP TABLE gallery_discovery");
  const restart = () => new GalleryDO(env.galleryStoreStates.get("gallery")!);
  restart();
  const q = "q=vmid&fields=measurements&limit=1";
  expect((await list(env, q)).total).toBe(0);
  await refreshGalleryCardsForStores(env);
  expect((await list(env, q)).total).toBe(70);
  restart();
  env.galleryQueries.length = 0;
  await refreshGalleryCardsForStores(env);
  expect((await list(env, q)).total).toBe(70);
  expect(
    env.galleryQueries.filter((text) =>
      text.includes("UPDATE gallery_discovery SET pending"),
    ),
  ).toHaveLength(0);
});
