// The Sim mark (#1545): stored verdicts are recorded locally by the Owner
// (scripts/gallery-sim-verify.mjs) and shown only to readers of each entry's
// testbench until its public date.

import { describe, expect, it } from "vitest";
import ngspiceProfile from "../containers/ngspice/hosted-sky130-profile.json";
import { routeGalleryRequest, type GalleryRouteRuntime } from "./gallery";
import { dividerProjectText } from "./gallery-simulation-checks.test-support";
import {
  type Harness,
  ORIGIN,
  adminOf,
  asReader,
  environment,
  makerOf,
  ownerAccountOf,
  projectText,
  seatOf,
  signIn,
  submitOne,
  testbenchProjectText,
} from "./gallery.test-support";

async function call(
  env: Harness,
  request: Request,
  runtime: GalleryRouteRuntime = {},
): Promise<Response> {
  const response = await routeGalleryRequest(asReader(request), env, runtime);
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
    // Reading an entry's check stays private to testbench readers.
    for (const cookie of [maker, owner]) {
      const read = await checkOf(env, id, cookie);
      expect(read.status).toBe(200);
    }
    for (const cookie of [
      await adminOf(env),
      await signIn(env.authDurable, "other@example.com"),
      undefined,
    ])
      expect((await checkOf(env, id, cookie)).status).toBe(404);
  });

  it("shows the Sim mark to the Owner, the author and AI peers until its public date, then to everyone", async () => {
    const env = environment();
    const maker = await makerOf(env);
    const claude = await seatOf(env, 0);
    const sol = await seatOf(env, 2);
    const owner = await ownerAccountOf(env);
    const other = await signIn(env.authDurable, "other@example.com");
    const curator = await adminOf(env);
    const person = await submitOne(env, "Person's divider", {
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
      wall: [person],
      detail: [person],
    });
    expect(await marked(env, sol, ids)).toEqual({ wall: [ai], detail: [ai] });
    for (const cookie of [other, curator, undefined])
      expect(await marked(env, cookie, ids)).toEqual({ wall: [], detail: [] });
    // A date to come keeps it private; once it has come, everyone sees it.
    const soon = { simulationMarkPublicFrom: "2999-01-01" };
    expect(await marked(env, other, ids, soon)).toEqual({
      wall: [],
      detail: [],
    });
    const since = { simulationMarkPublicFrom: "2026-01-01" };
    for (const cookie of [other, curator, undefined])
      expect(await marked(env, cookie, ids, since)).toEqual(both);
  });

  it("narrows the wall to the Sim mark and counts it only for a viewer who sees every mark", async () => {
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
    // Anyone else, the author of the passing circuit too, would learn which
    // circuits pass: before the public date their `sim=1` narrows nothing
    // and no count is sent.
    for (const cookie of [maker, other, undefined]) {
      const ignored = await wall("?sim=1", cookie);
      expect(ignored.entries.map((entry) => entry.id).sort()).toEqual(
        [passing, unchecked].sort(),
      );
      expect(ignored.filterCounts).not.toHaveProperty("sim");
      expect(await tagTotal(cookie)).toBe(2);
    }
    // Once the mark is public, everyone may.
    const since = { simulationMarkPublicFrom: "2026-01-01" };
    for (const cookie of [other, undefined]) {
      const shown = await wall("?sim=1", cookie, since);
      expect(shown.entries.map((entry) => entry.id)).toEqual([passing]);
      expect(shown.filterCounts.sim).toBe(1);
    }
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

describe("local simulation checks", () => {
  /** An entry with a testbench, and the Owner's token for a script. */
  async function setUp() {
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
      text: dividerProjectText("Divider", "vmid range 0.45 0.55 unit=V"),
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

  it("record the Owner's verdict, by token or same-origin session, private as the hosted one", async () => {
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

    const recorded = await send(path, { token }, body);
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
      check: { status: "pass", origin: "local" },
    });
    // The mark keeps the hosted one's readers until its public date.
    expect(await marked(env, owner, [id])).toEqual({
      wall: [id],
      detail: [id],
    });
    for (const cookie of [
      await adminOf(env),
      await signIn(env.authDurable, "other@example.com"),
      undefined,
    ])
      expect(await marked(env, cookie, [id])).toEqual({ wall: [], detail: [] });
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
