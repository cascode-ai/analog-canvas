import { it, expect } from "vitest";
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
    /hidden-maker|hidden-bio|originalActor|portfolio/,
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
