import { pair } from "./regional-resource-actions.test-support";
import { afterEach, expect, it, vi } from "vitest";
import { GALLERY_TAXONOMY_VERSION } from "../apps/editor/src/gallery-concepts";
import {
  signIn,
  adminOf,
  ownerAccountOf,
  ORIGIN,
  wiredProjectText,
} from "./gallery.test-support";
import { builtInSymbols } from "@icm/symbols";
import { deviceDescriptor } from "@icm/devices";
import { digest } from "./regional-auth-contract";

afterEach(() => vi.unstubAllGlobals());

function emptyGalleryRequest(
  path: string,
  method: "POST" | "DELETE",
  session: string,
  key: string,
): Request {
  return new Request(ORIGIN + path, {
    method,
    headers: {
      origin: ORIGIN,
      cookie: session,
      "idempotency-key": key,
      "content-type": "application/json",
      "content-length": "0",
    },
    body: new Uint8Array(),
  });
}

it("withdraws once after the peer waits through maintenance and network transit", async () => {
  const { cn, overseas, publish, auth } = await pair();
  const id = await publish(cn);
  const transport = globalThis.fetch;
  let delivered = 0;
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === "/api/resource-actions/lifecycle") {
        // Time passes before the writer redeems its command-bound authorization.
        auth.advance(65_000);
        delivered++;
      }
      if (new URL(request.url).pathname.endsWith("/changes")) {
        await new Promise<void>((resolve, reject) => {
          request.signal.addEventListener(
            "abort",
            () => reject(request.signal.reason),
            { once: true },
          );
          setTimeout(resolve, 45_000);
          started();
        });
      }
      return transport(request);
    },
  );
  try {
    const pending = overseas.call(
      `/api/gallery/${id}/recycle`,
      "POST",
      "held-withdrawal",
    );
    await waiting;
    await vi.advanceTimersByTimeAsync(45_000);
    const response = await pending;
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await (await cn.call(`/api/gallery/${id}`)).json()).status).toBe(
      "recycled",
    );
    expect(delivered).toBe(1);
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
});

it.each([63, 64, 65])(
  "confirms a prepared Like behind %i unrelated changes only after ordered delivery",
  async (count) => {
    const { cn, overseas, publish } = await pair();
    const id = await publish(overseas);
    const path = `/api/gallery/${id}/like`,
      key = "bounded-like";
    const command = await (
      await overseas.call(path + "/intent", "POST", key)
    ).json();
    for (let n = 0; n < count; n++)
      overseas.sql.exec(
        "INSERT INTO gallery_likes(entry_id,user_id,liked_at) VALUES (?,?,?)",
        id,
        "other-" + n,
        "2026-12-10",
      );
    const run = () => cn.call(path, "POST", key, { command });
    const result = await run();
    const sync = async (site: typeof cn, op: string, extra = {}) =>
      (
        await site.store.fetch(
          new Request("https://store/resource-sync/" + op, {
            method: "POST",
            body: JSON.stringify({ stream: "gallery-interactions", ...extra }),
          }),
        )
      ).json();
    expect((await sync(cn, "status")).received.sequence).toBe(64);
    if (count === 63) expect(result.status).toBe(200);
    else {
      expect(await result.json()).toEqual({
        error: "action-propagation-pending",
      });
      expect(result.headers.get("x-canvas-action-outcome")).toBe("syncing");
      cn.restart();
      for (let after = 64; after <= count; after++) {
        const envelope = await sync(overseas, "changes", { after });
        await sync(cn, "receive", { envelope });
        expect((await sync(cn, "status")).received.sequence).toBe(after + 1);
      }
    }
    const retry = await run();
    expect(await retry.json()).toEqual({
      likes: count + 1,
      likedByViewer: true,
    });
    expect(retry.headers.get("x-canvas-action-outcome")).toBe("visible");
    expect((await sync(overseas, "status")).sequence).toBe(count + 1);
  },
);

it("unlikes through the other entrance and reconciles a lost reply without toggling again", async () => {
  const { cn, overseas, publish, loseNextReply, cookie } = await pair();
  const id = await publish(overseas);
  const path = `/api/gallery/${id}/like`;
  const like = await overseas.route(
    emptyGalleryRequest(path, "POST", cookie, "first-like"),
  );
  expect(await like.json()).toEqual({ likes: 1, likedByViewer: true });
  const changed = await overseas.store.fetch(
    new Request("https://store/resource-sync/changes", {
      method: "POST",
      body: JSON.stringify({ stream: "gallery-interactions", after: 0 }),
    }),
  );
  await cn.store.fetch(
    new Request("https://store/resource-sync/receive", {
      method: "POST",
      body: JSON.stringify({
        stream: "gallery-interactions",
        envelope: await changed.json(),
      }),
    }),
  );
  loseNextReply();
  expect((await cn.call(path, "POST", "foreign-unlike")).status).toBe(503);
  overseas.restart();
  cn.restart();
  const retry = await cn.call(path, "POST", "foreign-unlike");
  expect(retry.status, await retry.clone().text()).toBe(200);
  expect(await retry.json()).toEqual({ likes: 0, likedByViewer: false });
  expect(await (await cn.call(path, "POST", "foreign-unlike")).json()).toEqual({
    likes: 0,
    likedByViewer: false,
  });
  // A new like can move the writer; the old command must still reconcile at its original writer.
  expect(await (await cn.call(path, "POST", "new-like")).json()).toEqual({
    likes: 1,
    likedByViewer: true,
  });
  const old = await cn.call(path, "POST", "foreign-unlike");
  expect(old.status).toBe(409);
  expect(
    (
      await (await cn.call("/api/gallery?source=community")).json()
    ).entries.find((entry: { id: string }) => entry.id === id).likes,
  ).toBe(1);
});

it("restores a foreign Gallery version from an empty HTTP request", async () => {
  const { cn, overseas, publish, cookie } = await pair();
  const path = `/api/gallery/${await publish(cn)}`;
  const updated = await cn.call(path, "PUT", "update-drawing", {
    name: "Updated drawing",
    projectText: wiredProjectText("Updated drawing", 240),
  });
  expect(updated.status, await updated.clone().text()).toBe(200);
  const { versions } = (await (await cn.call(path + "/versions")).json()) as {
    versions: { versionId: string; name: string }[];
  };
  expect(versions.map(({ name }) => name)).toEqual(["Regional lifecycle"]);
  const restored = await overseas.route(
    emptyGalleryRequest(
      path + `/versions/${versions[0]!.versionId}/restore`,
      "POST",
      cookie,
      "restore-drawing",
    ),
  );
  expect(restored.status, await restored.clone().text()).toBe(200);
  expect((await (await cn.call(path)).json()).entry.name).toBe(
    "Regional lifecycle",
  );
  expect((await (await overseas.call(path)).json()).entry.name).toBe(
    "Regional lifecycle",
  );
});

it("removes a foreign Gallery reference image from an empty HTTP request", async () => {
  const { cn, overseas, publish, cnCookie } = await pair();
  const path = `/api/gallery/${await publish(overseas)}`;
  const reference = path + "/reference";
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2]);
  const saved = await overseas.call(reference, "PUT", "save-reference", {
    image: { type: "image/png", data: png.toString("base64") },
    rights: true,
  });
  expect(saved.status, await saved.clone().text()).toBe(200);
  const removed = await cn.route(
    emptyGalleryRequest(reference, "DELETE", cnCookie, "remove-reference"),
  );
  expect(removed.status, await removed.clone().text()).toBe(200);
  expect((await overseas.call(reference)).status).toBe(404);
  expect((await cn.call(reference)).status).toBe(404);
  expect((await overseas.call(path)).status).toBe(200);
});

it("keeps a prepared like command intact when its retry enters through the other region", async () => {
  const { cn, overseas, publish, loseNextReply, auth, cnCookie, cookie } =
    await pair();
  const id = await publish(cn);
  const path = `/api/gallery/${id}/like`;
  const prepare = await cn.route(
    emptyGalleryRequest(path + "/intent", "POST", cnCookie, "travelling-like"),
  );
  expect(prepare.status, await prepare.clone().text()).toBe(200);
  const command = await prepare.json();
  const other = await signIn(auth.source.authDurable, "like-other@example.com");
  const switched = await overseas.route(
    new Request(ORIGIN + path, {
      method: "POST",
      headers: {
        cookie: other,
        origin: ORIGIN,
        "idempotency-key": "travelling-like",
      },
      body: JSON.stringify({ command }),
    }),
  );
  expect(switched.status).toBe(403);
  loseNextReply();
  expect(
    (await overseas.call(path, "POST", "travelling-like", { command })).status,
  ).toBe(503);
  cn.restart();
  const retry = await cn.call(path, "POST", "travelling-like", { command });
  expect(await retry.json()).toEqual({ likes: 1, likedByViewer: true });
  expect(
    (await overseas.call(path, "POST", "travelling-like", { command })).status,
  ).toBe(200);
  expect(
    (
      await overseas.call(path, "POST", "travelling-like", {
        command: { ...command, take: true },
      })
    ).status,
  ).toBe(400);
  const prepareUnlike = await overseas.route(
    emptyGalleryRequest(path + "/intent", "POST", cookie, "travelling-unlike"),
  );
  expect(prepareUnlike.status, await prepareUnlike.clone().text()).toBe(200);
  const unlike = { command: await prepareUnlike.json() };
  loseNextReply();
  expect(
    (await overseas.call(path, "POST", "travelling-unlike", unlike)).status,
  ).toBe(503);
  expect(
    await (
      await overseas.call(path, "POST", "travelling-unlike", unlike)
    ).json(),
  ).toEqual({ likes: 0, likedByViewer: false });
  expect(
    await (await cn.call(path, "POST", "travelling-unlike", unlike)).json(),
  ).toEqual({ likes: 0, likedByViewer: false });
});

it("changes the Owner's Dataset hearts across writers and refuses stale or forged intents", async () => {
  const { cn, overseas, auth } = await pair();
  const owner = await ownerAccountOf(auth.source),
    domesticOwner = await auth.connect(owner);
  const send = (
    site: typeof cn,
    path: string,
    key: string,
    body?: unknown,
    cookie = site === cn ? domesticOwner : owner,
  ) =>
    site.route(
      new Request(ORIGIN + path, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "idempotency-key": key },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const transfer = async (from: typeof cn, to: typeof cn, stream: string) => {
    const target = to.env.GALLERY.getByName("source:analoggenie");
    const status = await target.fetch("https://store/resource-sync/status", {
      method: "POST",
      body: JSON.stringify({ stream }),
    });
    const after = (await status.json()).received?.sequence ?? 0;
    const changes = await from.env.GALLERY.getByName(
      "source:analoggenie",
    ).fetch("https://store/resource-sync/changes", {
      method: "POST",
      body: JSON.stringify({ stream, after }),
    });
    expect(
      (
        await target.fetch("https://store/resource-sync/receive", {
          method: "POST",
          body: JSON.stringify({ stream, envelope: await changes.json() }),
        })
      ).status,
    ).toBe(200);
  };
  expect(
    (
      await send(
        overseas,
        "/api/gallery/sources/analoggenie/entries",
        "import",
        {
          entries: [
            { id: "ag-309", name: "Hearts", projectText: wiredProjectText() },
          ],
        },
      )
    ).status,
  ).toBe(200);
  await transfer(overseas, cn, "analoggenie");
  const path = "/api/gallery/ag-309/like";
  expect(await (await send(cn, path, "heart-one")).json()).toEqual({
    likes: 1,
    likedByViewer: true,
  });
  await transfer(cn, overseas, "analoggenie-interactions");
  expect(await (await send(overseas, path, "heart-two")).json()).toEqual({
    likes: 2,
    likedByViewer: true,
  });
  const command = await (
    await send(overseas, path + "/intent?take=1", "take-one")
  ).json();
  expect(
    await (
      await send(overseas, path + "?take=1", "take-one", { command })
    ).json(),
  ).toEqual({ likes: 1, likedByViewer: true });
  expect(
    await (await send(cn, path + "?take=1", "take-one", { command })).json(),
  ).toEqual({ likes: 1, likedByViewer: true });
  const stale = await (
    await send(overseas, path + "/intent", "stale-heart")
  ).json();
  expect((await send(cn, path, "newer-heart")).status).toBe(200);
  expect(
    (await send(overseas, path, "stale-heart", { command: stale })).status,
  ).toBe(409);
  expect((await cn.call(path, "POST", "take-one", { command })).status).toBe(
    400,
  );
  expect(
    (await send(cn, path + "?take=1", "take-one", { command }, "")).status,
  ).toBe(401);
  const peer = await overseas.route(
    new Request(ORIGIN + "/api/resource-actions/like", {
      method: "POST",
      headers: { authorization: "Bearer source-sync" },
      body: JSON.stringify({ ...command, target: "overseas" }),
    }),
  );
  expect(peer.status).toBe(401);
});

it("resolves a China-written Dataset review through the overseas entrance in its own stream", async () => {
  const { cn, overseas, auth } = await pair();
  const ownerCookie = await ownerAccountOf(auth.source);
  const cnOwner = await auth.connect(ownerCookie);
  const send = (
    site: typeof cn,
    cookie: string,
    path: string,
    method: string,
    body?: unknown,
  ) =>
    site.route(
      new Request(ORIGIN + path, {
        method,
        headers: { cookie, origin: ORIGIN },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const imported = await send(
    cn,
    cnOwner,
    "/api/gallery/sources/analoggenie/entries",
    "POST",
    {
      entries: [
        {
          id: "ag-308",
          name: "Synthetic Dataset",
          projectText: wiredProjectText(),
        },
      ],
    },
  );
  expect(imported.status, await imported.clone().text()).toBe(200);
  const transfer = async (stream: string) => {
    const source = cn.env.GALLERY.getByName("source:analoggenie");
    const target = overseas.env.GALLERY.getByName("source:analoggenie");
    const changes = await source.fetch("https://store/resource-sync/changes", {
      method: "POST",
      body: JSON.stringify({ stream, after: 0 }),
    });
    expect(
      (
        await target.fetch("https://store/resource-sync/receive", {
          method: "POST",
          body: JSON.stringify({ stream, envelope: await changes.json() }),
        })
      ).status,
    ).toBe(200);
  };
  const revision = (await (await cn.call("/api/gallery/ag-308")).json()).entry
    .previewRevision;
  const created = await cn.call(
    "/api/gallery/ag-308/reviews",
    "POST",
    undefined,
    {
      revision,
      verdict: "issue",
      flags: ["wiring"],
      note: "Synthetic Dataset review",
      marks: [],
    },
  );
  expect(created.status, await created.clone().text()).toBe(200);
  const reviewId = (await created.json()).review.id;
  await transfer("analoggenie-interactions");
  const response = await send(
    overseas,
    ownerCookie,
    `/api/gallery/ag-308/reviews/${reviewId}`,
    "PATCH",
    { resolved: true },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const visible = await send(
    overseas,
    ownerCookie,
    "/api/gallery/ag-308/reviews",
    "GET",
  );
  expect((await visible.json()).items[0].resolved).toBe(true);
  // Reconciliation of a terminal resolution cannot be reused for another intent.
  expect(
    (
      await send(
        overseas,
        ownerCookie,
        `/api/gallery/ag-308/reviews/${reviewId}`,
        "PATCH",
        { resolved: false },
      )
    ).status,
  ).toBe(400);
});

it("resolves a foreign review once, preserving Owner-only authority across a lost reply", async () => {
  const { cn, overseas, publish, auth, loseNextReply } = await pair();
  const id = await publish(cn);
  const revision = (await (await overseas.call(`/api/gallery/${id}`)).json())
    .entry.previewRevision;
  const reviewer = await signIn(
    auth.source.authDurable,
    "regional-reviewer@example.com",
  );
  const created = await overseas.route(
    new Request(ORIGIN + `/api/gallery/${id}/reviews`, {
      method: "POST",
      headers: { cookie: reviewer, origin: ORIGIN },
      body: JSON.stringify({
        revision,
        verdict: "issue",
        flags: ["wiring"],
        note: "Synthetic review",
        marks: [],
      }),
    }),
  );
  expect(created.status, await created.clone().text()).toBe(200);
  const reviewId = (await created.json()).review.id;
  const changes = await overseas.store.fetch(
    new Request("https://store/resource-sync/changes", {
      method: "POST",
      body: JSON.stringify({ stream: "gallery-interactions", after: 0 }),
    }),
  );
  expect(
    (
      await cn.store.fetch(
        new Request("https://store/resource-sync/receive", {
          method: "POST",
          body: JSON.stringify({
            stream: "gallery-interactions",
            envelope: await changes.json(),
          }),
        }),
      )
    ).status,
  ).toBe(200);
  // Its author changes its reasons at its writer from either entrance;
  // nobody else does.
  const retag = async (cookie: string, flags: string[]) =>
    cn.route(
      new Request(ORIGIN + `/api/gallery/${id}/reviews/${reviewId}`, {
        method: "PATCH",
        headers: { cookie, origin: ORIGIN },
        body: JSON.stringify({ flags }),
      }),
    );
  expect(
    (await retag(await auth.connect(await adminOf(auth.source)), ["loose"]))
      .status,
  ).toBe(403);
  const retagged = await retag(await auth.connect(reviewer), [
    "wiring",
    "loose",
  ]);
  expect(retagged.status, await retagged.clone().text()).toBe(200);
  expect(
    (await (await cn.call(`/api/gallery/${id}/reviews`)).json()).items[0].flags,
  ).toEqual(["wiring", "loose"]);
  const reporter = await auth.connect(reviewer);
  expect((await retag(reporter, [])).status).toBe(200);
  const restoredTags = await retag(reporter, ["wiring", "loose"]);
  expect(restoredTags.status, await restoredTags.clone().text()).toBe(200);
  expect(
    (await (await cn.call(`/api/gallery/${id}/reviews`)).json()).items[0].flags,
  ).toEqual(["wiring", "loose"]);

  const resolve = (cookie: string) =>
    cn.route(
      new Request(ORIGIN + `/api/gallery/${id}/reviews/${reviewId}`, {
        method: "PATCH",
        headers: { cookie, origin: ORIGIN },
        body: JSON.stringify({ resolved: true }),
      }),
    );
  expect((await resolve(await auth.connect(reviewer))).status).toBe(403);
  expect(
    (await resolve(await auth.connect(await adminOf(auth.source)))).status,
  ).toBe(403);
  const owner = await auth.connect(await ownerAccountOf(auth.source));
  loseNextReply();
  expect((await resolve(owner)).status).toBe(503);
  overseas.restart();
  const retry = await resolve(owner);
  expect(retry.status, await retry.clone().text()).toBe(200);
  expect(await retry.json()).toEqual({ ok: true });
  expect(
    (await (await cn.call(`/api/gallery/${id}/reviews`)).json()).items[0]
      .resolved,
  ).toBe(true);
  expect((await resolve(owner)).status).toBe(200);
});

it("keeps owner and moderator metadata permissions in the reverse direction", async () => {
  const { cn, overseas, publish, auth, cnCookie } = await pair();
  const id = await publish(cn);
  const stranger = await signIn(
    auth.source.authDurable,
    "metadata-reviewer@example.com",
  );
  const patch = (cookie: string, origin = ORIGIN) =>
    overseas.route(
      new Request(ORIGIN + `/api/gallery/${id}`, {
        method: "PATCH",
        headers: { cookie, origin, "idempotency-key": "review-metadata" },
        body: JSON.stringify({
          name: "Moderator name",
          description: "Moderated",
        }),
      }),
    );
  expect((await patch(stranger)).status).toBe(403);
  expect(
    (
      await auth.source.authDurable.fetch(
        new Request(ORIGIN + "/api/auth/users/role", {
          method: "POST",
          headers: { cookie: await adminOf(auth.source), origin: ORIGIN },
          body: JSON.stringify({
            email: "metadata-reviewer@example.com",
            role: "moderator",
          }),
        }),
      )
    ).status,
  ).toBe(200);
  expect((await patch(stranger, "https://unrelated.test")).status).toBe(403);
  expect((await patch(stranger)).status).toBe(200);
  expect((await (await cn.call(`/api/gallery/${id}`)).json()).entry.name).toBe(
    "Moderator name",
  );
  expect(
    (
      await overseas.call(`/api/gallery/${id}`, "PATCH", "invalid-fields", {
        name: " ",
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await cn.route(
        new Request(ORIGIN + `/api/gallery/${id}`, {
          method: "PATCH",
          headers: { cookie: cnCookie, origin: ORIGIN },
          body: "{",
        }),
      )
    ).status,
  ).toBe(400);
});

it("renames a foreign Gallery entry once across a lost reply and keeps later metadata on retry", async () => {
  const { cn, overseas, publish, loseNextReply } = await pair();
  const id = await publish(overseas);
  const input = { name: "Renamed in China", description: "A regional note" };
  loseNextReply();
  expect(
    (await cn.call(`/api/gallery/${id}`, "PATCH", "rename-once", input)).status,
  ).toBe(503);
  overseas.restart();
  const retry = await cn.call(
    `/api/gallery/${id}`,
    "PATCH",
    "rename-once",
    input,
  );
  expect(retry.status, await retry.clone().text()).toBe(200);
  expect(await retry.json()).toEqual({ id, ...input });
  expect(
    (await (await cn.call(`/api/gallery/${id}`)).json()).entry,
  ).toMatchObject(input);
  const history = await (
    await overseas.call(`/api/gallery/${id}/versions`)
  ).json();
  expect(history.versions).toHaveLength(1);
  expect(
    (
      await overseas.call(`/api/gallery/${id}`, "PATCH", "later-rename", {
        name: "Later name",
        description: "",
      })
    ).status,
  ).toBe(200);
  expect(
    (await cn.call(`/api/gallery/${id}`, "PATCH", "rename-once", input)).status,
  ).toBe(409);
  expect((await (await cn.call(`/api/gallery/${id}`)).json()).entry.name).toBe(
    "Later name",
  );
});

it("updates a foreign User Component with the same revision checks and confirms local visibility", async () => {
  const { overseas, cn } = await pair();
  const definition = {
    symbol: {
      ...builtInSymbols.find((s) => s.id === "resistor")!,
      name: "Regional resistor",
    },
    electrical: deviceDescriptor("resistor"),
  };
  expect(
    (
      await overseas.call(
        "/api/components/regional-resistor",
        "PUT",
        undefined,
        { revision: 0, definition },
      )
    ).status,
  ).toBe(200);
  const changes = await overseas.components.fetch(
    new Request("https://store/resource-sync/changes", {
      method: "POST",
      body: JSON.stringify({ stream: "components", after: 0 }),
    }),
  );
  expect(
    (
      await cn.components.fetch(
        new Request("https://store/resource-sync/receive", {
          method: "POST",
          body: JSON.stringify({
            stream: "components",
            envelope: await changes.json(),
          }),
        }),
      )
    ).status,
  ).toBe(200);
  definition.symbol.name = "Updated from China";
  const updated = await cn.call(
    "/api/components/regional-resistor",
    "PUT",
    "foreign-update",
    { revision: 1, definition },
  );
  expect(updated.status, await updated.clone().text()).toBe(200);
  expect((await updated.json()).entry).toMatchObject({
    revision: 2,
    definition: { symbol: { name: "Updated from China" } },
  });
  expect(
    (await (await cn.call("/api/components/regional-resistor")).json()).entry
      .revision,
  ).toBe(2);
  expect(
    (
      await overseas.call(
        "/api/components/regional-resistor",
        "PUT",
        "stale-update",
        { revision: 1, definition },
      )
    ).status,
  ).toBe(409);
  // Visibility changes and versions take the same route to their writer.
  const hidden = await cn.call(
    "/api/components/regional-resistor",
    "PATCH",
    "foreign-private",
    { revision: 2, action: "make-private" },
  );
  expect(hidden.status, await hidden.clone().text()).toBe(200);
  expect((await hidden.json()).entry).toMatchObject({
    revision: 3,
    status: "private",
  });
  definition.symbol.name = "Published from China";
  const published = await cn.call(
    "/api/components/regional-resistor",
    "PUT",
    "foreign-publish",
    { revision: 3, definition, visibility: "public" },
  );
  expect(published.status, await published.clone().text()).toBe(200);
  expect((await published.json()).entry).toMatchObject({
    revision: 4,
    status: "shared",
  });
  const versions = await (
    await overseas.call(
      "/api/components/regional-resistor?view=versions",
      "GET",
    )
  ).json();
  expect(
    versions.versions.map((version: { revision: number }) => version.revision),
  ).toEqual([3, 1]);
});

it("reconciles deletion of an oversized historical Component after restart without undoing a later restoration", async () => {
  const { cn, overseas, loseNextReply } = await pair();
  const path = "/api/components/domestic-resistor";
  expect(
    (
      await cn.call(path, "PUT", undefined, {
        revision: 0,
        definition: {
          symbol: {
            ...builtInSymbols.find((s) => s.id === "resistor")!,
            name: "Domestic resistor",
          },
          electrical: deviceDescriptor("resistor"),
        },
      })
    ).status,
  ).toBe(200);
  cn.legacyComponentDefinition("domestic-resistor", {
    legacy: "x".repeat(300_000),
  });
  const changes = await cn.components.fetch(
    new Request("https://store/resource-sync/changes", {
      method: "POST",
      body: JSON.stringify({ stream: "components", after: 0 }),
    }),
  );
  expect(
    (
      await overseas.components.fetch(
        new Request("https://store/resource-sync/receive", {
          method: "POST",
          body: JSON.stringify({
            stream: "components",
            envelope: await changes.json(),
          }),
        }),
      )
    ).status,
  ).toBe(200);
  const remove = () =>
    overseas.call(path, "PATCH", undefined, { revision: 1, action: "delete" });
  loseNextReply();
  expect((await remove()).status).toBe(503);
  cn.restart();
  const retry = await remove();
  expect(retry.status, await retry.clone().text()).toBe(200);
  expect((await retry.json()).entry).toMatchObject({
    revision: 2,
    status: "deleted",
  });
  expect((await (await overseas.call(path)).json()).entry).toMatchObject({
    revision: 2,
    status: "deleted",
  });
  const restored = await overseas.call(path, "PATCH", undefined, {
    revision: 2,
    action: "restore",
  });
  expect(restored.status, await restored.clone().text()).toBe(200);
  expect((await restored.json()).entry).toMatchObject({
    revision: 3,
    status: "shared",
  });
  expect((await remove()).status).toBe(409);
  expect((await (await cn.call(path)).json()).entry).toMatchObject({
    revision: 3,
    status: "shared",
  });
});

it("curates a foreign publication with revision checks and reconciles a lost reply exactly once", async () => {
  const { cn, overseas, publish, loseNextReply } = await pair();
  const id = await publish(overseas);
  const { entry } = await (await cn.call(`/api/gallery/${id}`)).json();
  const body = {
    tags: ["amplifier"],
    attention: {
      status: "needs-attention",
      issues: Array.from({ length: 12 }, () => ({
        kind: "suspected-disconnection",
        detail: "断".repeat(500),
      })),
    },
    expectedPreviewRevision: entry.previewRevision,
    expectedCurationRevision: entry.curationRevision,
  };
  const change = () =>
    cn.call(`/api/gallery/${id}/curation`, "PATCH", undefined, body);
  loseNextReply();
  expect((await change()).status).toBe(503);
  overseas.restart();
  const result = await change();
  expect(result.status, await result.clone().text()).toBe(200);
  expect((await result.json()).entry).toMatchObject({
    tags: ["amplifier"],
    curationRevision: 1,
  });
  expect(
    (await (await cn.call(`/api/gallery/${id}`)).json()).entry,
  ).toMatchObject({ tags: ["amplifier"], curationRevision: 1 });
  const stale = await overseas.call(
    `/api/gallery/${id}/curation`,
    "PATCH",
    undefined,
    { ...body, tags: ["buffer"] },
  );
  expect(stale.status).toBe(409);
});

it("writes a platform classification at the owning region and both regions read it", async () => {
  const { cn, overseas, publish } = await pair();
  const id = await publish(overseas);
  const read = async (site: typeof cn) =>
    (await (await site.call(`/api/gallery/${id}?summary=1`)).json()).entry;
  const before = await read(cn);
  const platform = {
    function: "adc",
    implementations: ["sar"],
    source: "agent",
    reviewed: false,
    by: "agent:test@1",
    at: "2026-12-20T00:00:00.000Z",
    taxonomyVersion: GALLERY_TAXONOMY_VERSION,
    receipt: "backfill-test",
  };
  const result = await cn.call(
    `/api/gallery/${id}/curation`,
    "PATCH",
    undefined,
    {
      classification: platform,
      expectedPreviewRevision: before.previewRevision,
      expectedCurationRevision: before.curationRevision,
    },
  );
  expect(result.status, await result.clone().text()).toBe(200);
  for (const site of [overseas, cn])
    expect(await read(site)).toMatchObject({
      tags: before.tags,
      platformClassification: platform,
      classification: { function: "adc", provenance: "platform" },
    });
});

it("keeps foreign component authority and the stricter component browser-origin check", async () => {
  const { cn, overseas, auth, cnCookie } = await pair();
  const path = "/api/components/guarded-resistor";
  const definition = {
    symbol: {
      ...builtInSymbols.find((s) => s.id === "resistor")!,
      name: "Guarded resistor",
    },
    electrical: deviceDescriptor("resistor"),
  };
  expect(
    (await overseas.call(path, "PUT", undefined, { revision: 0, definition }))
      .status,
  ).toBe(200);
  const changes = await overseas.components.fetch(
    new Request("https://store/resource-sync/changes", {
      method: "POST",
      body: JSON.stringify({ stream: "components", after: 0 }),
    }),
  );
  expect(
    (
      await cn.components.fetch(
        new Request("https://store/resource-sync/receive", {
          method: "POST",
          body: JSON.stringify({
            stream: "components",
            envelope: await changes.json(),
          }),
        }),
      )
    ).status,
  ).toBe(200);
  const stranger = await auth.connect(
    await signIn(auth.source.authDurable, "component-stranger@example.com"),
  );
  const remove = (
    cookie: string,
    site = "same-origin",
    revision = 1,
    action = "delete",
  ) =>
    cn.route(
      new Request(ORIGIN + path, {
        method: "PATCH",
        headers: { cookie, "sec-fetch-site": site },
        body: JSON.stringify({ revision, action }),
      }),
    );
  expect((await remove(stranger)).status).toBe(403);
  expect((await remove(cnCookie, "same-site")).status).toBe(403);
  const admin = await auth.connect(await adminOf(auth.source));
  expect((await remove(admin)).status).toBe(200);
  expect((await remove(cnCookie, "same-origin", 2, "restore")).status).toBe(
    403,
  );
  const forged = await overseas.route(
    new Request(ORIGIN + "/api/resource-actions/component", {
      method: "POST",
      headers: { authorization: "Bearer source-sync" },
      body: JSON.stringify({
        id: "guarded-resistor",
        operation: "status",
        commandId: "forged",
        target: "overseas",
        input: { revision: 2, action: "restore", admin: true },
      }),
    }),
  );
  expect(forged.status).toBe(401);
});

it("retains a duplicate Component publication outcome when the matching component is later withdrawn", async () => {
  const { overseas } = await pair();
  const definition = {
    symbol: {
      ...builtInSymbols.find((s) => s.id === "resistor")!,
      name: "Duplicate resistor",
    },
    electrical: deviceDescriptor("resistor"),
  };
  expect(
    (
      await overseas.call(
        "/api/components/first-resistor",
        "PUT",
        "first-create",
        { revision: 0, definition },
      )
    ).status,
  ).toBe(200);
  const duplicate = () =>
    overseas.call(
      "/api/components/second-resistor",
      "PUT",
      "duplicate-create",
      { revision: 0, definition },
    );
  const refused = await duplicate();
  expect(refused.status).toBe(409);
  const original = await refused.json();
  expect(original.code).toBe("COMPONENT_ALREADY_PUBLISHED");
  expect(
    (
      await overseas.call(
        "/api/components/first-resistor",
        "PATCH",
        undefined,
        { revision: 1, action: "delete" },
      )
    ).status,
  ).toBe(200);
  overseas.restart();
  const retried = await duplicate();
  expect(retried.status).toBe(409);
  expect(await retried.json()).toEqual(original);
});

it("deletes a foreign publication through either entrance and reconciles a lost reply after restart", async () => {
  const { cn, overseas, publish, loseNextReply } = await pair();
  const id = await publish(overseas);
  loseNextReply();
  expect(
    (await cn.call(`/api/gallery/${id}`, "DELETE", "delete-once")).status,
  ).toBe(503);
  overseas.restart();
  const reconciled = await cn.call(
    `/api/gallery/${id}`,
    "DELETE",
    "delete-once",
  );
  expect(reconciled.status, await reconciled.clone().text()).toBe(200);
  expect(await reconciled.json()).toEqual({ id, deleted: true });
  expect((await cn.call(`/api/gallery/${id}`)).status).toBe(404);
  expect((await overseas.call(`/api/gallery/${id}`)).status).toBe(404);

  const domesticId = await publish(cn);
  const deleted = await overseas.call(
    `/api/gallery/${domesticId}`,
    "DELETE",
    "reverse-delete",
  );
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect((await overseas.call(`/api/gallery/${domesticId}`)).status).toBe(404);
  expect((await cn.call(`/api/gallery/${domesticId}`)).status).toBe(404);
});

it("withdraws and restores a foreign publication through either entrance, visible before success", async () => {
  const { cn, overseas, publish } = await pair();
  for (const [source, entrance] of [
    [overseas, cn],
    [cn, overseas],
  ]) {
    const id = await publish(source!);
    const response = await entrance!.call(
      `/api/gallery/${id}/recycle`,
      "POST",
      crypto.randomUUID(),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(
      (await (await entrance!.call(`/api/gallery/${id}`)).json()).status,
    ).toBe("recycled");
    const restored = await entrance!.call(
      `/api/gallery/${id}/restore`,
      "POST",
      crypto.randomUUID(),
    );
    expect(restored.status, await restored.clone().text()).toBe(200);
    expect(
      (await (await entrance!.call(`/api/gallery/${id}`)).json()).status,
    ).toBe("public");
  }
});

it("keeps deletion ownership, curator bin requirements and command bindings across regions", async () => {
  const { cn, overseas, publish, auth } = await pair();
  const id = await publish(overseas);
  const stranger = await auth.connect(
    await signIn(auth.source.authDurable, "delete-stranger@example.com"),
  );
  const admin = await auth.connect(await adminOf(auth.source));
  const remove = (cookie: string) =>
    cn.route(
      new Request(ORIGIN + `/api/gallery/${id}`, {
        method: "DELETE",
        headers: {
          cookie,
          origin: ORIGIN,
          "idempotency-key": "guarded-delete",
        },
      }),
    );
  expect((await remove(stranger)).status).toBe(401);
  const publicDelete = await remove(admin);
  expect(publicDelete.status).toBe(409);
  expect(await publicDelete.json()).toMatchObject({ error: "not-recycled" });
  expect(
    (await cn.call(`/api/gallery/${id}/recycle`, "POST", "before-delete"))
      .status,
  ).toBe(200);
  expect((await remove(admin)).status).toBe(200);
  expect((await cn.call(`/api/gallery/${id}`)).status).toBe(404);
  // A receipt is per actor and bound to the original operation, even after deletion.
  expect((await remove(stranger)).status).toBe(404);
  const reused = await cn.route(
    new Request(ORIGIN + `/api/gallery/${id}/restore`, {
      method: "POST",
      headers: {
        cookie: admin,
        origin: ORIGIN,
        "idempotency-key": "guarded-delete",
      },
    }),
  );
  expect(reused.status).toBe(409);
  expect(await reused.json()).toMatchObject({ error: "command-reused" });
});

it("recovers a lost command reply after restart without a second mutation", async () => {
  const { cn, overseas, publish, loseNextReply } = await pair();
  const id = await publish(overseas),
    key = crypto.randomUUID();
  loseNextReply();
  expect(
    (await cn.call(`/api/gallery/${id}/recycle`, "POST", key)).status,
  ).toBe(503);
  const status = () =>
    overseas.route(
      new Request(ORIGIN + "/api/resource-sync/gallery/status", {
        headers: { authorization: "Bearer source-sync" },
      }),
    );
  const committed = await (await status()).json();
  overseas.restart();
  const recovered = await cn.call(`/api/gallery/${id}/recycle`, "POST", key);
  expect(recovered.status, await recovered.clone().text()).toBe(200);
  expect(await (await status()).json()).toMatchObject({
    sequence: committed.sequence,
  });
  expect((await (await cn.call(`/api/gallery/${id}`)).json()).status).toBe(
    "recycled",
  );
  expect(
    (await cn.call(`/api/gallery/${id}/restore`, "POST", key)).status,
  ).toBe(409);
});

it("reconciles a superseded restore without claiming the curator's withdrawn entry is public", async () => {
  const { cn, overseas, publish, auth, loseNextReply } = await pair();
  const id = await publish(overseas);
  expect(
    (await cn.call(`/api/gallery/${id}/recycle`, "POST", crypto.randomUUID()))
      .status,
  ).toBe(200);
  const key = crypto.randomUUID();
  loseNextReply();
  expect(
    (await cn.call(`/api/gallery/${id}/restore`, "POST", key)).status,
  ).toBe(503);
  const admin = await adminOf(auth.source);
  expect(
    (
      await overseas.route(
        new Request(ORIGIN + `/api/gallery/${id}/recycle`, {
          method: "POST",
          headers: {
            cookie: admin,
            origin: ORIGIN,
            "idempotency-key": crypto.randomUUID(),
          },
        }),
      )
    ).status,
  ).toBe(200);
  const reconciled = await cn.call(`/api/gallery/${id}/restore`, "POST", key);
  expect(reconciled.status).toBe(409);
  expect(await reconciled.json()).toMatchObject({ error: "action-superseded" });
  expect((await (await cn.call(`/api/gallery/${id}`)).json()).status).toBe(
    "recycled",
  );
});

it("does not announce a restore superseded during catch-up", async () => {
  const { cn, overseas, publish, auth, beforeNextCatchup } = await pair();
  const id = await publish(overseas);
  expect(
    (await cn.call(`/api/gallery/${id}/recycle`, "POST", crypto.randomUUID()))
      .status,
  ).toBe(200);
  const admin = await adminOf(auth.source);
  beforeNextCatchup(async () => {
    expect(
      (
        await overseas.route(
          new Request(ORIGIN + `/api/gallery/${id}/recycle`, {
            method: "POST",
            headers: {
              cookie: admin,
              origin: ORIGIN,
              "idempotency-key": crypto.randomUUID(),
            },
          }),
        )
      ).status,
    ).toBe(200);
  });
  const result = await cn.call(
    `/api/gallery/${id}/restore`,
    "POST",
    crypto.randomUUID(),
  );
  expect(result.status).toBe(409);
  expect(await result.json()).toMatchObject({ error: "action-superseded" });
  expect((await (await cn.call(`/api/gallery/${id}`)).json()).status).toBe(
    "recycled",
  );
});

it("preserves Dataset lifecycle refusal rather than using the Community store", async () => {
  const { cn } = await pair();
  const result = await cn.call(
    "/api/gallery/ag-123/recycle",
    "POST",
    crypto.randomUUID(),
  );
  expect(result.status).toBe(403);
  expect(await result.json()).toMatchObject({ error: "dataset-read-only" });
});

it("forwards Dataset curation with an Owner API token across regions and blocks bearer escalation on other lifecycle routes", async () => {
  const { cn, overseas, auth, publish } = await pair();
  const ownerCookie = await ownerAccountOf(auth.source);
  const outsiderCookie = await signIn(
    auth.source.authDurable,
    "outsider@example.com",
  );
  const cnOutsider = await auth.connect(outsiderCookie);
  const mint = async (cookie: string) =>
    (
      (await (
        await auth.source.authDurable.fetch(
          new Request(`${ORIGIN}/api/auth/owner-tokens`, {
            method: "POST",
            headers: { Origin: ORIGIN, Cookie: cookie },
            body: JSON.stringify({ label: "regional-curation" }),
          }),
        )
      ).json()) as { token: string }
    ).token;
  const ownerToken = await mint(ownerCookie);
  const outsiderToken = await mint(outsiderCookie);

  const imported = await overseas.route(
    new Request(`${ORIGIN}/api/gallery/sources/analoggenie/entries`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        entries: [
          {
            id: "ag-309",
            name: "AnalogGenie #309",
            tags: ["amplifier"],
            projectText: wiredProjectText(),
          },
        ],
      }),
    }),
  );
  expect(imported.status, await imported.clone().text()).toBe(200);

  // Replicate initial dataset row to CN so CN knows the entry's writer region.
  const sourceStore = overseas.env.GALLERY.getByName("source:analoggenie");
  const cnStore = cn.env.GALLERY.getByName("source:analoggenie");
  const changes = await sourceStore.fetch(
    "https://store/resource-sync/changes",
    {
      method: "POST",
      body: JSON.stringify({ stream: "analoggenie", after: 0 }),
    },
  );
  expect(
    (
      await cnStore.fetch("https://store/resource-sync/receive", {
        method: "POST",
        body: JSON.stringify({
          stream: "analoggenie",
          envelope: await changes.json(),
        }),
      })
    ).status,
  ).toBe(200);

  const initial = (await (
    await cn.call("/api/gallery/ag-309?summary=1")
  ).json()) as {
    entry: { previewRevision: string; curationRevision: number };
  };

  // Non-owner bearer token and invalid bearer are refused.
  const nonOwner = await cn.route(
    new Request(`${ORIGIN}/api/gallery/ag-309/curation`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${outsiderToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        tags: ["amplifier", "multi circuit"],
        expectedPreviewRevision: initial.entry.previewRevision,
        expectedCurationRevision: initial.entry.curationRevision,
      }),
    }),
  );
  expect(nonOwner.status).toBe(403);
  expect(await nonOwner.json()).toEqual({ error: "owner-only" });

  // Owner bearer token sets attention, then tag-only omitted attention preserves it across regions.
  const withAttention = await cn.route(
    new Request(`${ORIGIN}/api/gallery/ag-309/curation`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        tags: ["amplifier", "small signal model"],
        attention: {
          status: "needs-attention",
          issues: [{ kind: "other", detail: "keep across tag-only update" }],
        },
        expectedPreviewRevision: initial.entry.previewRevision,
        expectedCurationRevision: initial.entry.curationRevision,
      }),
    }),
  );
  expect(withAttention.status, await withAttention.clone().text()).toBe(200);

  const tagOnly = await cn.route(
    new Request(`${ORIGIN}/api/gallery/ag-309/curation`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        tags: ["amplifier", "small signal model", "multi circuit"],
        expectedPreviewRevision: initial.entry.previewRevision,
        expectedCurationRevision: 1,
      }),
    }),
  );
  expect(tagOnly.status, await tagOnly.clone().text()).toBe(200);
  expect((await tagOnly.json()).entry).toMatchObject({
    tags: ["amplifier", "small signal model", "multi circuit"],
    attention: { status: "needs-attention" },
    curationRevision: 2,
  });
  expect(
    (await (await cn.call("/api/gallery/ag-309?summary=1")).json()).entry,
  ).toMatchObject({
    tags: ["amplifier", "small signal model", "multi circuit"],
    curationRevision: 2,
  });

  // Regression: a non-curation lifecycle route must never forward Authorization to escalate to Owner.
  const communityId = await publish(overseas);
  const escalated = await cn.route(
    new Request(`${ORIGIN}/api/gallery/${communityId}/recycle`, {
      method: "POST",
      headers: {
        Cookie: cnOutsider,
        Origin: ORIGIN,
        Authorization: `Bearer ${ownerToken}`,
        "idempotency-key": crypto.randomUUID(),
      },
    }),
  );
  expect(escalated.status).toBe(401);
});

it("preserves the known commit when catch-up throws and reconciles the same operation", async () => {
  const { cn, overseas, publish, loseNextCatchup } = await pair();
  const id = await publish(overseas),
    key = crypto.randomUUID();
  loseNextCatchup();
  const pending = await cn.call(`/api/gallery/${id}/recycle`, "POST", key);
  expect(pending.status).toBe(503);
  expect(await pending.json()).toMatchObject({
    error: "action-propagation-pending",
  });
  expect(
    (await cn.call(`/api/gallery/${id}/recycle`, "POST", key)).status,
  ).toBe(200);
  expect((await (await cn.call(`/api/gallery/${id}`)).json()).status).toBe(
    "recycled",
  );
});

it("keeps curator withdrawal authority and refuses unauthenticated peer commands", async () => {
  const { cn, overseas, publish, auth } = await pair();
  const id = await publish(overseas);
  const admin = await auth.connect(await adminOf(auth.source));
  const rejected = await cn.route(
    new Request(ORIGIN + `/api/gallery/${id}/recycle`, {
      method: "POST",
      headers: {
        cookie: admin,
        origin: ORIGIN,
        "idempotency-key": crypto.randomUUID(),
      },
    }),
  );
  expect(rejected.status, await rejected.clone().text()).toBe(200);
  expect(
    (await cn.call(`/api/gallery/${id}/restore`, "POST", crypto.randomUUID()))
      .status,
  ).toBe(409);
  const forged = await overseas.route(
    new Request(ORIGIN + "/api/resource-actions/lifecycle", {
      method: "POST",
      headers: { authorization: "Bearer source-sync" },
      body: JSON.stringify({
        id,
        action: "restore",
        target: "overseas",
        commandId: crypto.randomUUID(),
        user: { isAdmin: true },
      }),
    }),
  );
  expect(forged.status).toBe(401);
});

it("refuses a different signed-in account and a foreign browser origin", async () => {
  const { cn, overseas, publish, auth, cnCookie } = await pair();
  const id = await publish(overseas);
  const stranger = await auth.connect(
    await signIn(auth.source.authDurable, "stranger@example.com"),
  );
  const command = (cookie: string, origin: string) =>
    cn.route(
      new Request(ORIGIN + `/api/gallery/${id}/recycle`, {
        method: "POST",
        headers: { cookie, origin, "idempotency-key": crypto.randomUUID() },
      }),
    );
  expect((await command(stranger, ORIGIN)).status).toBe(401);
  expect((await command(cnCookie, "https://foreign.test")).status).toBe(403);
  expect(
    (await (await overseas.call(`/api/gallery/${id}`)).json()).status,
  ).toBe("public");
});

it("binds delegation to the exact command and rejects it after the authority session ends", async () => {
  const { cn, overseas, publish, auth, cookie, cnCookie } = await pair();
  const id = await publish(overseas);
  const command = {
    id,
    action: "recycle",
    commandId: crypto.randomUUID(),
    target: "overseas",
  };
  const authorized = await cn.env
    .AUTH!.getByName("auth")
    .fetch("https://auth/internal/resource-action-authorize", {
      method: "POST",
      headers: { cookie: cnCookie },
      body: JSON.stringify({ binding: await digest(JSON.stringify(command)) }),
    });
  expect(authorized.status).toBe(200);
  const { token } = await authorized.json();
  const deliver = (body: unknown) =>
    overseas.route(
      new Request(ORIGIN + "/api/resource-actions/lifecycle", {
        method: "POST",
        headers: { authorization: "Bearer " + token },
        body: JSON.stringify(body),
      }),
    );
  expect((await deliver({ ...command, action: "restore" })).status).toBe(401);
  await auth.source.authDurable.fetch(
    new Request(ORIGIN + "/api/auth/logout", {
      method: "POST",
      headers: { origin: ORIGIN, cookie },
    }),
  );
  expect((await deliver(command)).status).toBe(401);
});
