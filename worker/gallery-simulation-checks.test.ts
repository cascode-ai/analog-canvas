import { publicMeasurement } from "./gallery-measurement";
import { unzipSync, strFromU8 } from "fflate";
import { ProjectInputIdentity } from "@icm/simulation-service";
import ota from "../apps/editor/src/examples/five-transistor-ota-sky130.icproj.json";
import { serializeProject, parseProject } from "@icm/project-protocol";
import { withTestDedication } from "./gallery.test-support";
// The Owner records Sim runs. The current publication controls who reads them.

import { describe, expect, it } from "vitest";
import ngspiceProfile from "../packages/devices/src/processes/installed/profiles/hosted-sky130-profile.json";
import { routeGalleryRequest, type GalleryRouteRuntime } from "./gallery";
import { callGallery } from "./gallery-requests";
import { dividerProjectText } from "./gallery-simulation-checks.test-support";
import {
  type Harness,
  ORIGIN,
  adminOf,
  asReader,
  environment,
  environmentWithStructuredCards,
  makerOf,
  ownerAccountOf,
  projectText,
  seatOf,
  signIn,
  submissionRequest,
  submitOne,
  testbenchProjectText,
} from "./gallery.test-support";

async function call(
  env: Harness,
  request: Request,
  runtime: GalleryRouteRuntime = {},
): Promise<Response> {
  const response = await routeGalleryRequest(
    asReader(await withTestDedication(env, request)),
    env,
    runtime,
  );
  if (!response) throw new Error("gallery route did not match");
  return response;
}

function queueChecks(
  env: Harness,
  cookie: string,
  body: unknown,
  origin = ORIGIN,
) {
  return call(
    env,
    new Request(`${ORIGIN}/api/gallery/simulation-checks`, {
      method: "POST",
      headers: {
        Origin: origin,
        Cookie: cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}

async function checkOf(env: Harness, id: string, cookie?: string) {
  return call(
    env,
    new Request(
      `${ORIGIN}/api/gallery/${id}/simulation-check`,
      cookie ? { headers: { Cookie: cookie } } : {},
    ),
  );
}

/** The ids carrying the Sim mark on the wall `cookie` reads, and in each entry's detail. */
async function marked(
  env: Harness,
  cookie: string | undefined,
  ids: string[],
  runtime: GalleryRouteRuntime = {},
) {
  const headers = cookie ? { Cookie: cookie } : undefined;
  const wall = (await (
    await call(
      env,
      new Request(`${ORIGIN}/api/gallery`, headers ? { headers } : {}),
      runtime,
    )
  ).json()) as { entries: { id: string; simVerified?: boolean }[] };
  const details = await Promise.all(
    ids.map(async (id) => {
      const response = await call(
        env,
        new Request(
          `${ORIGIN}/api/gallery/${id}?summary=1`,
          headers ? { headers } : {},
        ),
        runtime,
      );
      return (await response.json()) as {
        entry: { id: string; simVerified?: boolean };
      };
    }),
  );
  return {
    wall: wall.entries.filter((entry) => entry.simVerified).map((e) => e.id),
    detail: details
      .filter(({ entry }) => entry.simVerified)
      .map(({ entry }) => entry.id),
  };
}

/** A passing verdict, written as a finished check stores it. */
function seedPass(env: Harness, id: string): void {
  env.gallerySql.exec(
    "UPDATE gallery_entries SET simulation_check_json = ? WHERE id = ?",
    JSON.stringify({
      status: "pass",
      checkedAt: "2026-10-09T08:00:00.000Z",
      rule: 1,
      simulator: "ngspice ngspice-46",
      folders: [],
    }),
    id,
  );
}

describe("simulation checks", () => {
  it("keeps private Sim marks and filtered counts off the wall while a store still speaks the old protocol", async () => {
    const env = environment();
    const legacyTile = {
      id: "legacy",
      name: "Legacy",
      author: "Maker",
      simVerified: true,
    };
    env.GALLERY = {
      getByName: (name: string) => ({
        async fetch(input: string, init?: RequestInit) {
          const path = new URL(input).pathname;
          const body = JSON.parse(String(init?.body ?? "{}"));
          if (name === "source:analoggenie" && path === "/list-by-visible-sim")
            return Response.json({
              entries: [
                { id: "ag-123", publicSimulation: true, simVerified: true },
              ],
              total: 1,
              authors: ["Dataset"],
              filterCounts: { sim: 1, human: 1 },
            });
          if (name === "source:analoggenie" && path === "/tags-by-visible-sim")
            return Response.json({
              tags: [{ tag: "public", count: 1 }],
              groups: [],
            });
          if (path === "/list")
            return Response.json({
              entries: [legacyTile],
              filterCounts: body.simCount === true ? { sim: 1 } : {},
              total: 1,
              nextCursor: null,
            });
          if (path === "/tags")
            return Response.json({
              tags: [{ tag: "gain", count: 1 }],
              groups: [],
            });
          return Response.json({ error: "Unknown operation" }, { status: 404 });
        },
      }),
    };
    const read = async (path: string, cookie?: string) =>
      (
        await call(
          env,
          new Request(
            ORIGIN + "/api/gallery" + path,
            cookie ? { headers: { cookie } } : {},
          ),
        )
      ).json();
    const wall = await read("?source=community");
    expect(wall.entries).toHaveLength(1);
    expect(wall.filterCounts.sim).toBeUndefined();
    const curator = await adminOf(env);
    expect(
      (await read("?source=community", curator)).filterCounts.sim,
    ).toBeUndefined();
    const owner = await ownerAccountOf(env);
    expect(await read("?source=community&sim=1", owner)).toMatchObject({
      entries: [{ id: "legacy", simVerified: true }],
      filterCounts: { sim: 1 },
      total: 1,
    });
    expect(await read("?sim=1")).toMatchObject({
      entries: [{ id: "ag-123", simVerified: true }],
      total: 1,
      authors: [],
      filterCounts: { sim: 1, human: 0, datasets: 1 },
      sources: { analoggenie: 1 },
    });
    expect((await read("/tags?sim=1")).tags).toEqual([
      { tag: "public", count: 1 },
    ]);
    expect(wall.entries[0]).not.toHaveProperty("simVerified");
    expect(await read("?source=community&sim=1")).toMatchObject({
      entries: [],
      total: 0,
      nextCursor: null,
    });
    expect(await read("/tags?source=community&sim=1")).toEqual({
      tags: [],
      tagGroups: {},
      groups: [],
      functions: [],
      implementations: [],
      attributes: [],
      attributed: 0,
    });
  });

  it("keeps read progress Owner-only and retires server-side hosted queueing", async () => {
    const env = environment();
    const maker = await makerOf(env);
    const id = await submitOne(env, "Amplifier", {
      cookie: maker,
      text: testbenchProjectText("Amplifier"),
    });
    // An administrator who is not one of the Owner's accounts is refused.
    for (const cookie of [maker, await adminOf(env)]) {
      expect((await queueChecks(env, cookie, { ids: [id] })).status).toBe(403);
      expect(
        (
          await call(
            env,
            new Request(`${ORIGIN}/api/gallery/simulation-checks`, {
              headers: { Cookie: cookie },
            }),
          )
        ).status,
      ).toBe(403);
    }
    // The read credential carries no session.
    expect(
      (await call(env, new Request(`${ORIGIN}/api/gallery/simulation-checks`)))
        .status,
    ).toBe(401);
    const owner = await ownerAccountOf(env);
    expect(
      (
        await queueChecks(
          env,
          owner,
          { ids: [id] },
          "https://elsewhere.example",
        )
      ).status,
    ).toBe(403);

    const retired = await queueChecks(env, owner, { all: true });
    expect(retired.status).toBe(410);
    expect(await retired.json()).toMatchObject({
      error: "hosted-simulation-retired",
    });
    const progress = await call(
      env,
      new Request(`${ORIGIN}/api/gallery/simulation-checks`, {
        headers: { Cookie: owner },
      }),
    );
    expect(progress.status).toBe(200);
    expect(await progress.json()).toMatchObject({
      waiting: 0,
      current: null,
    });
    // All readers can open this publication's check.
    for (const cookie of [maker, owner]) {
      const read = await checkOf(env, id, cookie);
      expect(read.status).toBe(200);
    }
    for (const cookie of [
      await adminOf(env),
      await signIn(env.authDurable, "other@example.com"),
      undefined,
    ])
      expect((await checkOf(env, id, cookie)).status).toBe(200);
  });

  it("shows the Sim mark to the Owner, the author and AI peers according to the publication choice", async () => {
    const env = environment();
    const maker = await makerOf(env);
    const claude = await seatOf(env, 0);
    const sol = await seatOf(env, 2);
    const owner = await ownerAccountOf(env);
    const other = await signIn(env.authDurable, "other@example.com");
    const curator = await adminOf(env);
    const person = await submitOne(env, "Person's divider", {
      publicSimulation: false,
      cookie: maker,
      text: testbenchProjectText("Person's divider"),
    });
    const ai = await submitOne(env, "AI divider", {
      cookie: claude,
      text: testbenchProjectText("AI divider"),
    });
    seedPass(env, person);
    seedPass(env, ai);
    const ids = [person, ai];
    const both = { wall: [ai, person], detail: ids };

    expect(await marked(env, owner, ids)).toEqual(both);
    expect(await marked(env, maker, ids)).toEqual({
      wall: [ai, person],
      detail: ids,
    });
    expect(await marked(env, sol, ids)).toEqual({ wall: [ai], detail: [ai] });
    for (const cookie of [other, curator, undefined])
      expect(await marked(env, cookie, ids)).toEqual({
        wall: [ai],
        detail: [ai],
      });
  });

  it("narrows the wall to the Sim mark and counts it within the reader's visible publications", async () => {
    const env = environment();
    const maker = await makerOf(env);
    const owner = await ownerAccountOf(env);
    const other = await signIn(env.authDurable, "other@example.com");
    const passing = await submitOne(env, "Passing divider", {
      cookie: maker,
      text: testbenchProjectText("Passing divider"),
    });
    const unchecked = await submitOne(env, "Unchecked divider", {
      cookie: maker,
      text: testbenchProjectText("Unchecked divider"),
    });
    // Tagged, so the tag counts beside the wall say what it narrows to.
    for (const [id, name] of [
      [passing, "Passing divider"],
      [unchecked, "Unchecked divider"],
    ] as const)
      expect(
        (
          await call(
            env,
            new Request(`${ORIGIN}/api/gallery/${id}`, {
              method: "PUT",
              headers: {
                Origin: ORIGIN,
                Cookie: maker,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                name,
                description: "d",
                projectText: testbenchProjectText(name),
                publicSimulation: true,
                tags: ["amplifier"],
              }),
            }),
          )
        ).status,
      ).toBe(200);
    seedPass(env, passing);
    const wall = async (
      query: string,
      cookie?: string,
      runtime: GalleryRouteRuntime = {},
    ) =>
      (await (
        await call(
          env,
          new Request(
            `${ORIGIN}/api/gallery${query}`,
            cookie ? { headers: { Cookie: cookie } } : {},
          ),
          runtime,
        )
      ).json()) as {
        entries: { id: string }[];
        total: number;
        filterCounts: { sim?: number };
      };
    const tagTotal = async (cookie?: string) =>
      (
        (await (
          await call(
            env,
            new Request(
              `${ORIGIN}/api/gallery/tags?sim=1`,
              cookie ? { headers: { Cookie: cookie } } : {},
            ),
          )
        ).json()) as { tags: { tag: string; count: number }[] }
      ).tags.find((each) => each.tag === "amplifier")?.count;

    // An Owner account sees every mark, so it may narrow by it and count it.
    const narrowed = await wall("?sim=1", owner);
    expect(narrowed.entries.map((entry) => entry.id)).toEqual([passing]);
    expect(narrowed.total).toBe(1);
    expect(narrowed.filterCounts.sim).toBe(1);
    expect((await wall("", owner)).filterCounts.sim).toBe(1);
    expect(await tagTotal(owner)).toBe(1);
    // Off indexes alone: the verdict sits past each row's Project and SVG.
    const counting = env.galleryQueries.find(
      (query) => query.includes("AS total") && query.includes("AS sim"),
    )!;
    const searches = env.gallerySql
      .exec<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${counting}`,
        ...Array.from(
          { length: (counting.match(/\?/g) ?? []).length },
          () => "",
        ),
      )
      .toArray()
      .map((step) => step.detail)
      .filter((detail) => /^SEARCH [es] /u.test(detail));
    expect(searches.length).toBeGreaterThanOrEqual(2);
    for (const detail of searches) expect(detail).toContain("COVERING INDEX");
    for (const cookie of [maker, other, undefined]) {
      const shown = await wall("?sim=1", cookie);
      expect(shown.entries.map((entry) => entry.id)).toEqual([passing]);
      expect(shown.filterCounts.sim).toBe(1);
      expect(await tagTotal(cookie)).toBe(1);
    }
    expect(
      (
        await call(
          env,
          new Request(`${ORIGIN}/api/gallery/${passing}`, {
            method: "PUT",
            headers: {
              Origin: ORIGIN,
              Cookie: maker,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              name: "Passing divider",
              description: "d",
              projectText: testbenchProjectText("Passing divider"),
              tags: ["amplifier"],
              publicSimulation: false,
            }),
          }),
        )
      ).status,
    ).toBe(200);
    expect((await wall("?sim=1")).total).toBe(0);
    expect((await wall("?q=divider")).filterCounts.sim).toBe(0);
    expect(await tagTotal()).toBeUndefined();
    expect((await wall("?sim=1", maker)).total).toBe(1);
  });

  it("publishes the model's explicit author figures, bounds and feature", async () => {
    let answer: unknown;
    const env = environment(
        {},
        {
          GALLERY_AI: {
            async run() {
              return { response: answer };
            },
          },
        },
      ),
      cookie = await makerOf(env),
      id = await submitOne(env, "Reported OTA", { cookie });
    async function publish(
      description: string,
      result: unknown = { readings: [] },
    ) {
      answer = result;
      const response = await call(
        env,
        new Request(ORIGIN + "/api/gallery/" + id, {
          method: "PUT",
          headers: {
            Origin: ORIGIN,
            Cookie: cookie,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "Reported OTA",
            description,
            projectText: projectText("Reported OTA"),
          }),
        }),
      );
      expect(response.status).toBe(200);
      await callGallery(env, "refresh-gallery-cards", {});
      const detail = await call(
        env,
        new Request(ORIGIN + "/api/gallery/" + id + "?summary=1"),
      );
      return (await detail.json()).entry.card;
    }
    const reported = (
      label: string,
      value: string,
      unit: string,
      quote: string,
      conditions: string[] = [],
    ) => ({ source: "author", label, value, unit, quote, conditions });
    expect(
      await publish(
        "A 47.5 MHz BW 67 dB SNDR ADC\nBased Quantizer in 28 nm CMOS\nGraduate Student Member, IEEE",
      ),
    ).toBeUndefined();
    expect(
      await publish(
        "The CMFB uses a current-mirror loaded error amplifier (~30 dB gain) and compensation.",
      ),
    ).toBeUndefined();
    expect(
      await publish(
        "The reference amplifier has gain 84 dB. This circuit has gain 40 dB.",
        {
          readings: [
            reported("Gain", "40", "dB", "This circuit has gain 40 dB."),
          ],
        },
      ),
    ).toMatchObject({ metrics: ["Gain 40 dB"] });
    expect(
      await publish("At VDD 1.0 V, gain 55 dB and at VDD 1.8 V, PM 80°.", {
        readings: [
          reported("Gain", "55", "dB", "At VDD 1.0 V, gain 55 dB", [
            "VDD 1.0 V",
          ]),
          reported("PM", "80", "°", "at VDD 1.8 V, PM 80°.", ["VDD 1.8 V"]),
        ],
      }),
    ).toMatchObject({ metrics: ["Gain 55 dB", "PM 80°"], conditions: [] });
    const separatePoints = await call(
      env,
      new Request(ORIGIN + "/api/gallery/" + id + "?summary=1"),
    );
    expect((await separatePoints.json()).entry.cardReadings).toEqual([
      { label: "Gain", value: "55 dB", conditions: ["VDD 1.0 V"] },
      { label: "PM", value: "80°", conditions: ["VDD 1.8 V"] },
    ]);
    const prose = await (
      await call(
        env,
        new Request(ORIGIN + "/api/gallery/" + id + "?publicCard=1"),
      )
    ).json();
    expect(prose.measurement.readings).toEqual([
      { label: "Gain", value: "55 dB", conditions: ["VDD 1.0 V"] },
    ]);
    expect(prose.measurement.source).toBe("From description");
    expect(prose.measurement).not.toHaveProperty("status");
    const bound = "With 10 pF of load, gain ≥ 91 dB.";
    expect(
      await publish(bound, {
        readings: [reported("Gain", "≥ 91", "dB", bound, ["10 pF of load"])],
      }),
    ).toMatchObject({
      metrics: ["Gain ≥ 91 dB"],
      conditions: ["10 pF of load"],
    });
    expect(
      await publish(
        'S. Huang et al., "A 70dB SNDR 80MHz BW filter", IEEE ISSCC.',
      ),
    ).toBeUndefined();
    expect(
      await publish("Voltage offset, 0.02 V. CM gain −4.2 dB. DC gain 31 dB.", {
        readings: [reported("DC gain", "31", "dB", "DC gain 31 dB.")],
      }),
    ).toMatchObject({
      source: "author",
      metrics: ["DC gain 31 dB"],
      conditions: [],
    });
    const range = "At fs = 10 MHz (200 fF), 71–77° PM.";
    expect(
      await publish(range, {
        readings: [reported("PM", "71–77", "°", range, ["fs = 10 MHz"])],
      }),
    ).toMatchObject({
      source: "author",
      metrics: ["PM 71–77°"],
      conditions: ["fs = 10 MHz"],
    });
    const phase = "≥ 75° phase margin at −40 to 125 °C.";
    expect(
      await publish(phase, {
        readings: [reported("PM", "≥ 75", "°", phase, ["−40 to 125 °C"])],
      }),
    ).toMatchObject({ metrics: ["PM ≥ 75°"], conditions: ["−40 to 125 °C"] });
    expect(
      await publish("The circuit uses chopper stabilization.", {
        readings: [],
        feature: "The circuit uses chopper stabilization.",
      }),
    ).toMatchObject({
      metrics: [],
      feature: "The circuit uses chopper stabilization.",
    });
  });

  it("omits ambiguous working points inside conditional decks and imperative sweeps", async () => {
    const env = environmentWithStructuredCards(),
      cookie = await makerOf(env);
    const source = dividerProjectText("Switched", "vmid > 0.4 unit=V");
    for (const [i, command] of [
      ".if (0)\\nCload out 0 99p\\n.endif",
      "Vsrc VDD 0 1.8\\n.control\\nalter Vsrc=0.9\\n.endc",
    ].entries()) {
      const text = source.replace("* @spec", command + "\\n* @spec");
      const id = await submitOne(env, "Controlled " + i, { cookie, text });
      await callGallery(env, "refresh-gallery-cards", {});
      const result = await call(
        env,
        new Request(ORIGIN + "/api/gallery/" + id + "?summary=1"),
      );
      const { entry } = await result.json();
      expect(entry.card?.source).toBe("target");
      expect(entry.card.conditions).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/Load|VDD/u)]),
      );
    }
  });

  it("shows reachable targets, a completed out-of-range measurement, and drops stale values on a TB change", async () => {
    const env = environmentWithStructuredCards(),
      cookie = await makerOf(env);
    const text = dividerProjectText(
      "Divider",
      'vmid range 0.45 0.55 unit=V label="Midpoint"',
    );
    const id = await submitOne(env, "Divider", { cookie, text });
    const card = async () => {
      await callGallery(env, "refresh-gallery-cards", {});
      const result = await call(
        env,
        new Request(ORIGIN + "/api/gallery?source=community"),
      );
      return (await result.json()).entries[0].card;
    };
    expect(await card()).toMatchObject({
      source: "target",
      metrics: ["Midpoint @ 1 V [0.45, 0.55] V"],
    });
    const measured = {
      name: "vmid",
      expected: "[0.45, 0.55]",
      value: 0.61,
      unit: "V",
      judgment: "failed",
      reason: "outside-spec",
    };
    const owner = await ownerAccountOf(env);
    const path = ORIGIN + "/api/gallery/" + id + "/simulation-check";
    const input = await (
      await call(
        env,
        new Request(path + "/input", { headers: { Cookie: owner } }),
      )
    ).json();
    const result = await call(
      env,
      new Request(path, {
        method: "POST",
        headers: {
          Cookie: owner,
          Origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectDigest: input.projectDigest,
          testbenchDigest: input.testbenchDigest,
          status: "fail",
          checkedAt: "2026-11-25T00:00:00Z",
          folders: [
            {
              name: "Divider DC",
              status: "fail",
              code: "outside-spec",
              profileId: ngspiceProfile.id,
              specs: [measured],
            },
          ],
        }),
      }),
    );
    expect(result.status).toBe(200);
    expect(await card()).toMatchObject({
      source: "measured",
      metrics: ["Midpoint @ 1 V 0.61 V"],
      conditions: expect.arrayContaining(["SKY130", "V1 sweep 0–1 V"]),
    });
    const detail = await (
      await call(
        env,
        new Request(ORIGIN + "/api/gallery/" + id + "?publicCard=1"),
      )
    ).json();
    expect(detail).toMatchObject({
      measurement: {
        source: "Simulated",
        status: "fail",
        readings: [{ actual: 0.61, judgment: "failed" }],
      },
    });
    expect(detail.entry).not.toHaveProperty("simVerified");
    const save = async (spec: string, publicSimulation = true) =>
      expect(
        (
          await call(
            env,
            new Request(ORIGIN + "/api/gallery/" + id, {
              method: "PUT",
              headers: { Cookie: cookie, Origin: ORIGIN },
              body: JSON.stringify({
                name: "Divider",
                description: "",
                projectText: dividerProjectText("Divider", spec),
                publicSimulation,
              }),
            }),
          )
        ).status,
      ).toBe(200);
    await save('vmid >= 0.5 unit=V label="Midpoint"');
    expect(await card()).toMatchObject({
      source: "target",
      metrics: ["Midpoint @ 1 V ≥ 0.5 V"],
    });
    await save('vmid >= 0.5 unit=V label="Midpoint"', false);
    expect(await card()).toBeUndefined();
  });

  it("clears an entry's verdict once its Project or testbench changes, not its tags", async () => {
    const env = environment();
    const maker = await makerOf(env);
    const owner = await ownerAccountOf(env);
    const id = await submitOne(env, "Amplifier", {
      cookie: maker,
      text: testbenchProjectText("Amplifier"),
    });
    const update = (fields: Record<string, unknown>) =>
      call(
        env,
        new Request(`${ORIGIN}/api/gallery/${id}`, {
          method: "PUT",
          headers: {
            Origin: ORIGIN,
            Cookie: maker,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "Amplifier",
            description: "d",
            ...fields,
          }),
        }),
      );
    const verdict = async () =>
      (
        (await (await checkOf(env, id, owner)).json()) as {
          check: { status: string } | null;
        }
      ).check;

    seedPass(env, id);
    expect(
      (
        await update({
          projectText: testbenchProjectText("Amplifier"),
          tags: ["amplifier"],
        })
      ).status,
    ).toBe(200);
    expect(await verdict()).toMatchObject({ status: "pass" });

    // Only the testbench's Spec changes.
    expect(
      (
        await update({
          projectText: testbenchProjectText("Amplifier", "gain_db > 60"),
        })
      ).status,
    ).toBe(200);
    expect(await verdict()).toBeNull();
    expect(await marked(env, owner, [id])).toEqual({ wall: [], detail: [] });

    seedPass(env, id);
    expect(
      (await update({ projectText: projectText("Amplifier") })).status,
    ).toBe(200);
    expect(await verdict()).toBeNull();
  });
});

/** What the Owner's local check reports for the divider whose Spec it met. */
function localPass(digests: {
  projectDigest: string;
  testbenchDigest: string;
}) {
  return {
    projectDigest: digests.projectDigest,
    testbenchDigest: digests.testbenchDigest,
    status: "pass",
    checkedAt: "2026-11-22T09:00:00.000Z",
    folders: [
      {
        name: "Divider DC",
        status: "pass",
        simulator: "ngspice ngspice-46",
        profileId: ngspiceProfile.id,
        specs: [
          {
            name: "vmid",
            expected: "[0.45, 0.55]",
            value: 0.5,
            unit: "V",
            judgment: "pass",
          },
        ],
      },
    ],
  };
}

it("prefers a failed OTA corner to the same passing metric", () => {
  const project = parseProject(JSON.stringify(ota));
  project.simulationFolders = project.simulationFolders.filter((f) =>
    ["AC response (TT)", "AC response (FF)"].includes(f.name),
  );
  const folders = project.simulationFolders.map((f, index) => {
    const deck = f.input.files.find((file) => file.path === f.input.entry)!;
    deck.text = deck.text.replace(
      ".control",
      '* @spec measure_ac_gain_1k > 40 unit=dB label="Gain"\n.control',
    );
    return {
      name: f.name,
      status: index ? ("fail" as const) : ("pass" as const),
      specs: [
        {
          name: "measure_ac_gain_1k",
          expected: "> 40",
          value: index ? 37 : 42,
          unit: "dB",
          judgment: index ? "failed" : "pass",
        },
      ],
    };
  });
  const measurement = publicMeasurement(
    { publicSimulation: true },
    serializeProject(project),
    {
      folders,
      status: "fail",
      rule: 1,
      origin: "local",
      simulator: null,
      checkedAt: "2026-12-01T00:00:00Z",
    },
  );
  expect(measurement).toMatchObject({
    folderName: "AC response (FF)",
    conditions: expect.arrayContaining(["FF"]),
    readings: [{ actual: 37, judgment: "failed" }],
  });
});
it("reports only the selected OTA experiment and its drawn load", async () => {
  const env = environment();
  const project = parseProject(JSON.stringify(ota));
  for (const load of ["1p", "2p"]) {
    const cl = project.documents
      .find((d) => d.id === project.topDocumentId)!
      .instances.find((i) => i.reference === "CL")!;
    cl.netlist!.parameters.value = load;
    const folder = project.simulationFolders.find(
      (f) => f.name === "AC response (TT)",
    )!;
    const deck = folder.input.files.find(
      (file) => file.path === folder.input.entry,
    )!;
    if (load === "1p")
      deck.text = deck.text.replace(
        ".control",
        [
          '* @spec measure_ac_gain_1k > 40 unit=dB label="Gain"',
          '* @spec measure_ac_ugf > 1e6 unit=Hz label="UGF"',
          ".control",
        ].join("\n"),
      );
    const id = await submitOne(env, "OTA " + load, {
      text: serializeProject(project),
      publicSimulation: true,
    });
    const result = await call(
      env,
      new Request(ORIGIN + "/api/gallery/" + id + "?publicCard=1"),
    );
    expect(await result.json()).toMatchObject({
      measurement: {
        source: "Design target",
        folderId: folder.id,
        conditions: expect.arrayContaining([
          "CL " + load[0] + " pF",
          "VDD 1.8 V",
          "IBIAS 15 µA",
          "27 °C",
        ]),
        readings: [{ name: "measure_ac_gain_1k" }, { name: "measure_ac_ugf" }],
      },
    });
  }
  const folder = project.simulationFolders.find(
    (f) => f.name === "AC response (TT)",
  )!;
  const bound = folder.input.circuitBindings[0]!;
  folder.input.circuitBindings.push({
    ...bound,
    id: "unused",
    path: "unused.spice",
  });
  bound.emission = "subcircuit";
  const id = await submitOne(env, "Only definitions", {
    text: serializeProject(project),
    publicSimulation: true,
  });
  const response = await call(
    env,
    new Request(ORIGIN + "/api/gallery/" + id + "?publicCard=1"),
  );
  const detail = await response.json();
  expect(detail.measurement.conditions).not.toContain("CL 2 pF");
});
describe("local simulation checks", () => {
  /** An entry with a testbench, and the Owner's token for a script. */
  async function setUp(sharedSpec?: string) {
    const env = environment();
    const maker = await makerOf(env);
    const owner = await ownerAccountOf(env);
    const minted = (await (
      await env.authDurable.fetch(
        new Request(`${ORIGIN}/api/auth/owner-tokens`, {
          method: "POST",
          headers: { Origin: ORIGIN, Cookie: owner },
          body: JSON.stringify({ label: "simulation machine" }),
        }),
      )
    ).json()) as { token: string };
    const id = await submitOne(env, "Divider", {
      cookie: maker,
      text: dividerProjectText(
        "Divider",
        sharedSpec ?? "vmid range 0.45 0.55 unit=V",
      ),
      ...(sharedSpec ? { publicSimulation: true } : {}),
    });
    /** A script's request: the bearer alone; or a browser's, with `cookie`. */
    const send = (
      path: string,
      who: { token?: string; cookie?: string; origin?: string },
      body?: unknown,
    ) =>
      call(
        env,
        new Request(`${ORIGIN}${path}`, {
          ...(body === undefined
            ? {}
            : { method: "POST", body: JSON.stringify(body) }),
          headers: {
            "content-type": "application/json",
            ...(who.token ? { Authorization: `Bearer ${who.token}` } : {}),
            ...(who.cookie ? { Cookie: who.cookie } : {}),
            ...(who.origin ? { Origin: who.origin } : {}),
          },
        }),
      );
    const input = async () =>
      (await (
        await send(`/api/gallery/${id}/simulation-check/input`, {
          token: minted.token,
        })
      ).json()) as {
        projectText: string;
        projectDigest: string;
        testbenchDigest: string;
      };
    return { env, maker, owner, token: minted.token, id, send, input };
  }

  it("give the Owner alone the entries, their testbenches and digests", async () => {
    const { env, maker, token, id, send } = await setUp();
    const inputs = await send("/api/gallery/simulation-checks/inputs", {
      token,
    });
    expect(inputs.status).toBe(200);
    expect(await inputs.json()).toEqual({
      entries: [{ id, name: "Divider" }],
    });
    const input = await send(`/api/gallery/${id}/simulation-check/input`, {
      token,
    });
    expect(input.status).toBe(200);
    const read = (await input.json()) as Record<string, string>;
    expect(read).toMatchObject({
      id,
      name: "Divider",
      projectDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      testbenchDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(JSON.parse(read.projectText!).simulationFolders).toHaveLength(1);

    for (const path of [
      "/api/gallery/simulation-checks/inputs",
      `/api/gallery/${id}/simulation-check/input`,
    ]) {
      // Its author and a curator are not the Owner; nor is no one.
      for (const cookie of [maker, await adminOf(env)])
        expect((await send(path, { cookie })).status).toBe(403);
      expect((await send(path, {})).status).toBe(401);
      expect((await send(path, { token: "acot_wrong" })).status).toBe(401);
    }
    expect(
      (await send("/api/gallery/unknown-1/simulation-check/input", { token }))
        .status,
    ).toBe(404);
  });

  it("let the Owner's token replace an entry's testbench, keeping its byline", async () => {
    const { env, maker, token, id, send, input } = await setUp();
    const project = JSON.parse((await input()).projectText);
    const file = project.simulationFolders[0].input.files[0];
    file.text += "\n* fixed by the Owner";
    const update = (who: { token?: string; cookie?: string }) =>
      call(
        env,
        new Request(`${ORIGIN}/api/gallery/${id}`, {
          method: "PUT",
          body: JSON.stringify({
            name: "Divider",
            description: "",
            projectText: JSON.stringify(project),
          }),
          headers: {
            "content-type": "application/json",
            ...(who.token ? { Authorization: `Bearer ${who.token}` } : {}),
            ...(who.cookie ? { Cookie: who.cookie } : {}),
          },
        }),
      );
    const author = async () =>
      (
        (await (
          await send(`/api/gallery/${id}`, { cookie: maker })
        ).json()) as {
          entry: { author: string };
        }
      ).entry.author;
    const byline = await author();
    expect((await update({ token: "acot_wrong" })).status).toBe(401);
    expect((await update({ token })).status).toBe(200);
    const stored = JSON.parse((await input()).projectText);
    expect(stored.simulationFolders[0].input.files[0].text).toBe(file.text);
    expect(await author()).toBe(byline);
  });

  it("refuses author evidence with an unrelated input even at publication", async () => {
    const { env, maker, input } = await setUp();
    const snapshot = await input();
    const response = await call(
      env,
      submissionRequest(
        {
          name: "Divider",
          description: "",
          projectText: snapshot.projectText,
          publicSimulation: true,
          authorReport: {
            folderId: "unknown",
            inputRevision: "0".repeat(64),
            folder: localPass(snapshot).folders[0],
          },
        },
        { cookie: maker },
      ),
    );
    expect(response.status).toBe(409);
  });
  it("shows a shared author report without awarding Sim or publishing private evidence", async () => {
    const { env, maker, input } = await setUp();
    const snapshot = await input();
    const project = parseProject(snapshot.projectText);
    const folderId = project.simulationFolders[0]!.id;
    const inputRevision = await new ProjectInputIdentity().read(
      project,
      folderId,
    );
    const pass = localPass(snapshot);
    const authorReport = {
      folderId,
      inputRevision,
      checkedAt: pass.checkedAt,
      folder: {
        ...pass.folders[0],
        execution: {
          inputDigest: "1".repeat(64),
          environment: "2".repeat(64),
          testbench: "3".repeat(64),
          binary: null,
          models: null,
          process: null,
          startup: null,
        },
      },
    };
    const publish = (publicSimulation: boolean) =>
      call(
        env,
        submissionRequest(
          {
            name: "Divider",
            description: "",
            projectText: snapshot.projectText,
            publicSimulation,
            authorReport,
          },
          { cookie: maker },
        ),
      );
    const first = await call(
      env,
      submissionRequest(
        {
          name: "Divider",
          description: "",
          publicSimulation: true,
          projectText: snapshot.projectText.replace("range 0.45 0.55", "> 0.6"),
          authorReport: {
            ...authorReport,
            capturedLimits: [
              {
                path: project.simulationFolders[0]!.input.entry,
                line:
                  project.simulationFolders[0]!.input.files.find(
                    (f) => f.path === project.simulationFolders[0]!.input.entry,
                  )!
                    .text.split("\n")
                    .findIndex((line) => line.includes("@spec")) + 1,
                text: "* @spec vmid range 0.45 0.55 unit=V",
              },
            ],
          },
        },
        { cookie: maker },
      ),
    );
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as { id: string }).id;
    expect(await (await checkOf(env, firstId)).json()).toMatchObject({
      check: {
        applicability: "reassessed",
        origin: "author",
        testbenchDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
        folders: [{ execution: { testbench: "3".repeat(64) } }],
      },
    });
    expect((await publish(false)).status).toBe(409);
    const response = await publish(true);
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    expect(await (await checkOf(env, id)).json()).toMatchObject({
      check: {
        origin: "author",
        rule: 0,
        folderId,
        inputRevision,
        status: "pass",
      },
    });
    expect(await marked(env, maker, [id])).toEqual({ wall: [], detail: [] });
    const url = ORIGIN + "/api/gallery/" + id;
    const { entry } = (await (
      await call(env, new Request(url + "?summary=1"))
    ).json()) as { entry: { revisionId: string } };
    const archive = await call(
      env,
      new Request(url + "?artifact=zip&revisionId=" + entry.revisionId),
    );
    const files = unzipSync(new Uint8Array(await archive.arrayBuffer()));
    expect(
      JSON.parse(strFromU8(files["manifest.json"]!)).evidence,
    ).toMatchObject({
      folderId,
      inputRevision,
      origin: "author",
      status: "pass",
    });
    const rename = await call(
      env,
      new Request(ORIGIN + "/api/gallery/" + id, {
        method: "PUT",
        headers: {
          Cookie: maker,
          Origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Renamed divider",
          description: "",
          projectText: snapshot.projectText,
        }),
      }),
    );
    expect(rename.status).toBe(200);
    expect(await (await checkOf(env, id)).json()).toMatchObject({
      check: { origin: "author", inputRevision },
    });
    const revise = async (publicSimulation: boolean) =>
      call(
        env,
        new Request(ORIGIN + "/api/gallery/" + id, {
          method: "PUT",
          headers: {
            Cookie: maker,
            Origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "Renamed divider",
            description: "",
            publicSimulation,
            projectText: snapshot.projectText.replace(
              "range 0.45 0.55",
              "> 0.6",
            ),
          }),
        }),
      );
    expect((await revise(true)).status).toBe(200);
    expect(await (await checkOf(env, id)).json()).toMatchObject({
      check: {
        origin: "author",
        status: "pass",
        rule: 0,
        folders: [
          {
            specs: [
              { value: 0.5, judgment: "pass", revised: { judgment: "failed" } },
            ],
          },
        ],
      },
    });
    const card = async () =>
      (
        await call(
          env,
          new Request(ORIGIN + "/api/gallery/" + id + "?publicCard=1", {
            headers: { Cookie: maker },
          }),
        )
      ).json();
    expect(await card()).toMatchObject({
      measurement: {
        source: "Author report",
        folderId,
        readings: [
          {
            name: "vmid",
            actual: 0.5,
            judgment: "pass",
            revised: { judgment: "failed" },
          },
        ],
      },
    });
    const latestPackage = async () => {
      const summary = (await (
        await call(env, new Request(url + "?summary=1"))
      ).json()) as { entry: { revisionId: string } };
      const result = await call(
        env,
        new Request(
          url + "?artifact=zip&revisionId=" + summary.entry.revisionId,
        ),
      );
      const bytes = unzipSync(new Uint8Array(await result.arrayBuffer()));
      return JSON.parse(strFromU8(bytes["manifest.json"]!));
    };
    expect((await latestPackage()).evidence).toMatchObject({
      applicability: "reassessed",
      folders: [
        { specs: [{ judgment: "pass", revised: { judgment: "failed" } }] },
      ],
    });
    expect((await revise(false)).status).toBe(200);
    const privateCard = await card();
    expect(privateCard).not.toHaveProperty("measurement");
    expect(privateCard).not.toHaveProperty("simulationCheck");
    expect(JSON.stringify(privateCard)).not.toContain("vmid");
    expect(
      (
        await call(
          env,
          new Request(url + "?artifact=zip&revisionId=" + entry.revisionId),
        )
      ).status,
    ).toBe(409);
    expect(await latestPackage()).toMatchObject({ tests: [], evidence: null });
    expect((await checkOf(env, id)).status).toBe(404);
  });
  it.each([
    { kind: "Spec", value: null, reason: "measurement-missing" },
    { kind: "measurement", value: null, reason: "measurement-missing" },
    { kind: "measurement", value: 0.5, reason: "ambiguous-measurement" },
  ])(
    "drops a retained check when another $kind is unevaluated ($reason)",
    async ({ kind, value, reason }) => {
      const constrained = kind === "Spec";
      const { env, maker, id, token, send, input } = await setUp(
        `vmid > 0.8 unit=V\n* @spec other ${constrained ? "> 0 " : ""}unit=V`,
      );
      const snapshot = await input();
      const pass = localPass(snapshot);
      const folder = pass.folders[0]!;
      const unavailable = { name: "other", unit: "V", value, reason };
      const recorded = await send(
        `/api/gallery/${id}/simulation-check`,
        { token },
        {
          ...pass,
          status: "fail",
          folders: [
            {
              ...folder,
              status: "fail",
              code: "outside-spec",
              specs: [
                {
                  ...folder.specs[0],
                  expected: "> 0.8",
                  judgment: "failed",
                  reason: "outside-spec",
                },
                ...(constrained
                  ? [
                      {
                        ...unavailable,
                        expected: "> 0",
                        judgment: "not-evaluated",
                      },
                    ]
                  : []),
              ],
              execution: {
                inputDigest: "1".repeat(64),
                environment: "2".repeat(64),
                binary: null,
                models: null,
                process: null,
                startup: null,
                measurements: constrained ? [] : [unavailable],
              },
            },
          ],
        },
      );
      expect(recorded.status).toBe(200);
      expect(await (await checkOf(env, id)).json()).toMatchObject({
        check: { status: "fail" },
      });
      const edited = await call(
        env,
        new Request(`${ORIGIN}/api/gallery/${id}`, {
          method: "PUT",
          headers: {
            Origin: ORIGIN,
            Cookie: maker,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: "Divider",
            description: "d",
            publicSimulation: true,
            projectText: snapshot.projectText.replace(
              "vmid > 0.8",
              "vmid > 0.4",
            ),
          }),
        }),
      );
      expect(edited.status).toBe(200);
      expect(await (await checkOf(env, id)).json()).toMatchObject({
        check: null,
      });
    },
  );
  it("record the Owner's verdict, by token or same-origin session, with the publication choice", async () => {
    const { env, maker, owner, token, id, send, input } = await setUp();
    const body = localPass(await input());
    const path = `/api/gallery/${id}/simulation-check`;
    expect(
      (await send(path, { cookie: maker, origin: ORIGIN }, body)).status,
    ).toBe(403);
    expect(
      (
        await send(
          path,
          { cookie: owner, origin: "https://elsewhere.example" },
          body,
        )
      ).status,
    ).toBe(403);
    expect((await send(path, {}, body)).status).toBe(401);

    const forged = structuredClone(body);
    Object.assign(forged.folders[0]!, { verified: true });
    expect((await send(path, { token }, forged)).status).toBe(400);
    const recorded = await send(path, { token }, body);
    expect(
      (
        await send(
          path,
          { token },
          { ...body, checkedAt: "2026-11-21T00:00:00Z" },
        )
      ).status,
    ).toBe(409);
    expect(recorded.status).toBe(200);
    expect(await recorded.json()).toMatchObject({
      recorded: true,
      check: {
        status: "pass",
        rule: 1,
        origin: "local",
        simulator: "ngspice ngspice-46",
        checkedAt: "2026-11-22T09:00:00.000Z",
      },
    });
    expect(
      (await send(path, { cookie: owner, origin: ORIGIN }, body)).status,
    ).toBe(200);
    expect(await (await checkOf(env, id, maker)).json()).toMatchObject({
      check: {
        status: "pass",
        origin: "local",
        projectDigest: body.projectDigest,
        testbenchDigest: body.testbenchDigest,
      },
    });
    // The local and hosted records use the publication choice.
    expect(await marked(env, owner, [id])).toEqual({
      wall: [id],
      detail: [id],
    });
    for (const cookie of [
      await adminOf(env),
      await signIn(env.authDurable, "other@example.com"),
      undefined,
    ])
      expect(await marked(env, cookie, [id])).toEqual({
        wall: [id],
        detail: [id],
      });
  });

  it("refuse a verdict that does not speak for what is stored", async () => {
    const { env, maker, token, id, send, input } = await setUp();
    const path = `/api/gallery/${id}/simulation-check`;
    const pass = localPass(await input());
    const spec = pass.folders[0]!.specs[0]!;
    const refusal = async (body: unknown) => {
      const response = await send(path, { token }, body);
      return [
        response.status,
        ((await response.json()) as { error?: string }).error,
      ];
    };

    expect(await refusal({ ...pass, projectDigest: "0".repeat(64) })).toEqual([
      409,
      "stale-content",
    ]);
    expect(await refusal({ ...pass, testbenchDigest: "x" })).toEqual([
      400,
      "invalid-fields",
    ]);
    // A status its folders do not give, another testbench's folder, a
    // passing folder with a missed Spec, a check from the future.
    expect(await refusal({ ...pass, status: "fail" })).toEqual([
      400,
      "inconsistent-verdict",
    ]);
    expect(
      await refusal({
        ...pass,
        folders: [{ ...pass.folders[0], name: "Another folder" }],
      }),
    ).toEqual([400, "folders-mismatch"]);
    expect(
      await refusal({
        ...pass,
        folders: [
          { ...pass.folders[0], specs: [{ ...spec, judgment: "failed" }] },
        ],
      }),
    ).toEqual([400, "invalid-fields"]);
    expect(
      await refusal({ ...pass, checkedAt: "2999-01-01T00:00:00Z" }),
    ).toEqual([400, "invalid-fields"]);
    // A missed Spec is a verdict like any other.
    expect(
      await refusal({
        ...pass,
        status: "fail",
        folders: [
          {
            ...pass.folders[0],
            status: "fail",
            code: "outside-spec",
            specs: [{ ...spec, judgment: "failed", reason: "outside-spec" }],
          },
        ],
      }),
    ).toEqual([200, undefined]);

    // An edit since the check was read: refused, and the mark it had is gone.
    expect((await send(path, { token }, pass)).status).toBe(200);
    const edited = await call(
      env,
      new Request(`${ORIGIN}/api/gallery/${id}`, {
        method: "PUT",
        headers: {
          Origin: ORIGIN,
          Cookie: maker,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Divider",
          description: "d",
          projectText: dividerProjectText("Divider", "vmid > 0.4 unit=V"),
        }),
      }),
    );
    expect(edited.status).toBe(200);
    expect(
      ((await (await checkOf(env, id, maker)).json()) as { check: unknown })
        .check,
    ).toBeNull();
    expect(await refusal(pass)).toEqual([409, "stale-content"]);

    // No testbench, nothing to record.
    const plain = await submitOne(env, "Plain", {
      cookie: maker,
      text: projectText("Plain"),
    });
    const plainInput = (await (
      await send(`/api/gallery/${plain}/simulation-check/input`, { token })
    ).json()) as { projectDigest: string; testbenchDigest: string | null };
    expect(plainInput.testbenchDigest).toBeNull();
    const none = await send(
      `/api/gallery/${plain}/simulation-check`,
      { token },
      {
        ...pass,
        projectDigest: plainInput.projectDigest,
        testbenchDigest: "0".repeat(64),
      },
    );
    expect(none.status).toBe(409);
    expect(await none.json()).toEqual({ error: "no-testbench" });
  });
});
