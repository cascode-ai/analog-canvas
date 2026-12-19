import { it, expect, vi } from "vitest";
import { VIEWS_SINCE } from "../apps/editor/src/gallery-views";
import { accounts } from "./regional-auth.test-support";
import worker from "./index";
import { AGENT_API_VERSION } from "@icm/agent-adapter";
import { createEmptyProject } from "@icm/model";
import { BrowserAgentProjectHost } from "../apps/editor/src/agent/browser-agent-project-host";
import {
  editorFetchAs,
  adminOf,
  makerOf,
  seatOf,
  ORIGIN,
  route,
  submitOne,
} from "./gallery.test-support";

it("saves visibility and first Share across regions, ignoring the retired traffic setting", async () => {
  const h = accounts(),
    env = h.source;
  const cookie = await makerOf(env);
  const regional = await h.connect(cookie);
  const path = "/api/auth/portfolio";
  const get = async () => (await h.call(path, regional)).json();
  const { username } = await get();
  const account = (await (await h.call("/api/auth/me", regional)).json()).user
    .id;
  const save = (body: object) =>
    h.call(path, regional, "POST", { account, username, ...body });
  const first = await get();
  expect(first).toMatchObject({ visible: true, version: 0 });
  expect(first).not.toHaveProperty("traffic");
  expect(
    (await save({ visible: false, version: 0, account: "another" })).status,
  ).toBe(403);
  expect((await save({ visible: false })).status).toBe(409);
  expect(
    (await save({ share: "prepare", visible: false, version: 0 })).status,
  ).toBe(200);
  expect((await save({ share: "complete" })).status).toBe(200);
  expect(await get()).toMatchObject({ visible: false, version: 1 });
  // A tab opened before the setting was retired still saves its edits.
  expect(
    (
      await save({
        visible: true,
        version: 1,
        username: "different",
        traffic: false,
      })
    ).status,
  ).toBe(200);
  const last = await get();
  expect(last).toMatchObject({
    visible: true,
    version: 2,
    username: "different",
  });
  expect(last).not.toHaveProperty("traffic");
  expect((await save({ visible: false, version: 1 })).status).toBe(409);
});

it("shows public views to all and Insights to whoever sees the profile, in both regions", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(VIEWS_SINCE + "T12:00:00Z"));
  try {
    const h = accounts(),
      env = h.source;
    const cookie = await makerOf(env),
      other = await adminOf(env);
    const id = await submitOne(env, "Public circuit", { cookie });
    const read = (key: string, viewer = "", store = env) =>
      route(
        store,
        new Request(ORIGIN + "/api/gallery/" + key, {
          headers: { cookie: viewer },
        }),
      );
    const view = (viewer: string) =>
      route(
        env,
        new Request(ORIGIN + "/api/gallery/" + id + "/view", {
          method: "POST",
          headers: { cookie: viewer, origin: ORIGIN },
        }),
      );
    const { username } = await (
      await env.authDurable.fetch(
        new Request(ORIGIN + "/api/auth/portfolio", { headers: { cookie } }),
      )
    ).json();
    const account = (await (await read(id + "?summary=1")).json()).ownerUserId;
    // Its author's own view does not count; two other browsers' do.
    for (const viewer of [cookie, "", other]) await view(viewer);
    const path = "portfolio/" + username;
    const byline = "bylines?ids=" + id;
    const wall = async () =>
      (
        await (await route(env, new Request(ORIGIN + "/api/gallery"))).json()
      ).entries.find((entry: { id: string }) => entry.id === id).views;
    for (const [version, visible] of [false, true, false, true].entries()) {
      const result = await env.authDurable.fetch(
        new Request(ORIGIN + "/api/auth/portfolio", {
          method: "POST",
          headers: { cookie, origin: ORIGIN },
          body: JSON.stringify({
            account,
            username: "current-name",
            version,
            visible,
          }),
        }),
      );
      expect(result.status).toBe(200);
      // A circuit's views are public on its card, whatever its author's profile.
      expect(await wall()).toBe(2);
      for (const viewer of ["", other, cookie]) {
        const shown = visible || viewer === cookie;
        const card = await read(byline, viewer);
        expect(card.headers.get("cache-control")).toContain("no-store");
        const row = (await card.json()).cards[0];
        expect(row.username).toBe(visible ? "current-name" : undefined);
        expect(row).not.toHaveProperty("opens");
        for (const target of [path, "portfolio/current-name"]) {
          const summary = await read(target, viewer);
          expect(summary.status).toBe(shown ? 200 : 404);
          const info = await summary.json();
          expect(info.insights).toBe(shown ? true : undefined);
          expect(JSON.stringify(info)).not.toMatch(
            /"traffic"|"visible"|"opens"/,
          );
          const response = await read(target + "?insights=30", viewer);
          expect(response.status).toBe(shown ? 200 : 404);
          expect(response.headers.get("cache-control")).toContain("no-store");
          if (shown)
            expect(await response.json()).toMatchObject({
              views: 2,
              entries: [{ id, views: 2 }],
            });
          else expect(await response.json()).toEqual({ error: "not-found" });
        }
      }
      const remote = await read(path + "?insights=30", "", h.resources);
      expect(remote.status).toBe(visible ? 200 : 404);
    }
    expect(await (await read(path + "?preview=1")).text()).not.toMatch(
      /opens|"views"|insights|traffic/,
    );
  } finally {
    vi.useRealTimers();
  }
});

it("keeps attribution but gates current and former handles at the authority across regions", async () => {
  const h = accounts(),
    env = h.source;
  const cookie = await makerOf(env),
    other = await adminOf(env);
  const regional = await h.connect(cookie);
  const path = "/api/auth/portfolio";
  const get = async () => (await h.call(path, regional)).json();
  const save = async (data: object) =>
    h.call(path, regional, "POST", { account: actor, ...data });
  const read = async (key: string, viewer = "") =>
    route(
      env,
      new Request(ORIGIN + "/api/gallery/" + key, {
        headers: { cookie: viewer },
      }),
    );
  const work = await submitOne(env, "Public byline", { cookie });
  const settings = await get();
  expect(settings).toMatchObject({
    visible: true,
    firstShare: true,
    version: 0,
  });
  const old = settings.username;
  const actor = (await (await read(work + "?summary=1")).json()).ownerUserId;
  const publicKeys = [
    "bylines?ids=" + work,
    work + "/tree",
    "contributor-profiles?ids=" + actor,
  ];
  for (const key of publicKeys)
    expect(await (await read(key)).text()).toContain(old);
  const preview = await read("portfolio/" + old + "?preview=1");
  expect(preview.headers.get("cache-control")).toBe("no-store");
  expect(await preview.json()).toMatchObject({
    username: old,
    counts: { circuits: 1 },
  });
  expect(
    (
      await save({
        username: "hidden-maker",
        visible: false,
        version: 0,
        bio: "hidden-bio",
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await save({
        account: "other-account",
        username: "wrong-user",
        visible: true,
        version: 1,
      })
    ).status,
  ).toBe(403);
  expect(
    (await save({ username: "hidden-maker", bio: "stale", version: 0 })).status,
  ).toBe(409);
  const document = async (handle: string, viewer = "") =>
    worker.fetch(
      new Request(ORIGIN + "/@" + handle, { headers: { cookie: viewer } }),
      {
        ...env,
        ASSETS: {
          fetch: async (request: Request) => {
            const url = new URL(request.url);
            // The production asset binding normalizes literal @ in SPA paths.
            if (url.pathname.startsWith("/@"))
              return Response.redirect(url.href.replace("/@", "/%40"), 307);
            return new Response("<html>app</html>", {
              headers: { "content-type": "text/html" },
            });
          },
        },
      } as unknown as Parameters<typeof worker.fetch>[1],
    );
  const ownerView = await document(old, cookie);
  expect(ownerView.status).toBe(200);
  expect(ownerView.headers.get("cache-control")).toContain("no-store");
  for (const handle of [old, "hidden-maker", "missing-maker"]) {
    expect((await document(handle)).status).toBe(404);
    expect((await document(handle, other)).status).toBe(404);
  }
  const project = createEmptyProject("agent", "Test");
  const host = new BrowserAgentProjectHost({
    getProjectSessionId: () => "test",
    getProject: () => project,
    getActiveDocumentId: () => project.topDocumentId,
    commitProjectStructure: () => undefined,
    dispatchProjectTransaction: () => {
      throw Error("unexpected edit");
    },
    fetch: editorFetchAs(env, other),
  });
  const common = {
    apiVersion: AGENT_API_VERSION,
    requestId: "hidden",
    includeRights: true,
  } as const;
  const detail = await host.handle({
    ...common,
    operation: "read-gallery-entry",
    galleryEntryId: work,
    netlistFormat: null,
  });
  const listed = await host.handle({
    ...common,
    operation: "list-gallery",
    limit: 10,
  });
  expect(detail).toMatchObject({ ok: true, entry: { author: "maker" } });
  expect(listed).toMatchObject({
    ok: true,
    entries: [{ id: work, author: "maker" }],
  });
  expect(JSON.stringify([detail, listed])).not.toMatch(
    /hidden-maker|hidden-bio|originalActor|portfolio|traffic|insights|"opens"/,
  );
  const missing = await (await read("portfolio/missing-maker")).text();
  for (const viewer of ["", other])
    for (const name of [old, "hidden-maker"])
      for (const suffix of ["", "?preview=1"]) {
        const hidden = await read("portfolio/" + name + suffix, viewer);
        expect(hidden.status).toBe(404);
        expect(hidden.headers.get("cache-control")).toBe("no-store");
        expect(await hidden.text()).toBe(missing);
      }
  expect(await (await read("portfolio/" + old, cookie)).json()).toMatchObject({
    mine: true,
    bio: "hidden-bio",
  });
  for (const key of publicKeys) {
    const text = await (await read(key)).text();
    expect(text).not.toContain("hidden-maker");
    expect(text).not.toContain(old);
    expect(text).not.toContain("hidden-bio");
  }
  expect((await (await read(work + "/tree")).json()).current).toMatchObject({
    author: "maker",
    name: "Public byline",
  });
  expect(
    (await (await read("?tier=all&owner=" + actor)).json()).entries.map(
      (e: { id: string }) => e.id,
    ),
  ).toContain(work);
  expect(
    (
      await save({
        share: "prepare",
        account: actor,
        version: 0,
        visible: true,
      })
    ).status,
  ).toBe(409);
  expect((await save({ share: "complete", account: actor })).status).toBe(200);
  expect(await get()).toMatchObject({ visible: false, firstShare: false });
  expect(
    (
      await save({
        share: "prepare",
        account: actor,
        version: 1,
        visible: true,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await save({
        username: "hidden-maker",
        visible: true,
        version: (await get()).version,
      })
    ).ok,
  ).toBe(true);
  expect((await document(old)).status).toBe(200);
  expect((await (await read("portfolio/" + old)).json()).username).toBe(
    "hidden-maker",
  );
  expect(
    (await (await read("portfolio/hidden-maker")).json()).circuits,
  ).toEqual([work]);
  const peer = (key: string, viewer = "") =>
    route(
      h.resources,
      new Request(ORIGIN + "/api/gallery/" + key, {
        headers: { cookie: viewer },
      }),
    );
  expect((await peer("portfolio/" + old)).status).toBe(200);
  expect(
    (
      await save({
        username: "hidden-maker",
        visible: false,
        version: (await get()).version,
      })
    ).ok,
  ).toBe(true);
  expect((await peer("portfolio/" + old)).status).toBe(404);
  expect((await peer("portfolio/hidden-maker?preview=1")).status).toBe(404);
  expect((await peer("portfolio/" + old, regional)).status).toBe(200);
  expect(
    (
      await route(
        env,
        new Request(ORIGIN + "/api/gallery/" + work + "/recycle", {
          method: "POST",
          headers: { origin: ORIGIN, cookie },
        }),
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await save({
        username: "hidden-maker",
        visible: true,
        version: (await get()).version,
      })
    ).ok,
  ).toBe(true);
  expect(await (await peer("portfolio/" + old)).json()).toMatchObject({
    circuits: [],
  });
  expect((await peer(work + "/tree")).status).toBe(404);
  expect(
    await (await peer("contributor-profiles?ids=" + actor)).json(),
  ).toEqual({ names: {} });
  const ai = await seatOf(env, 0);
  expect(
    (
      await env.authDurable.fetch(
        new Request(ORIGIN + path, {
          method: "POST",
          headers: { cookie: ai, origin: ORIGIN },
          body: JSON.stringify({
            username: "managed",
            visible: false,
            version: 0,
          }),
        }),
      )
    ).status,
  ).toBe(409);
});
