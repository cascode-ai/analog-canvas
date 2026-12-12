import { sha256Hex } from "@icm/derived";
import { afterEach, expect, it, vi } from "vitest";
import {
  ORIGIN,
  environment,
  makerOf,
  route,
  signIn,
  sqliteState,
  submitOne,
  wiredProjectText,
} from "./gallery.test-support";
import { routeRegionalSubmissions } from "./regional-submissions";
import { lookupAccounts } from "./sync-identity";
import { ResourceReplica } from "./resource-replica";
import { pair } from "./regional-resource-actions.test-support";

afterEach(() => vi.unstubAllGlobals());

it("delivers Likes, comments and replies to the pre-history schema, holding edits for upgrade", async () => {
  const { overseas, cn, auth, publish } = await pair();
  const id = await publish(overseas),
    base = "/api/gallery/" + id;
  const reviews = base + "/reviews",
    revision = (await (await overseas.call(base)).json()).entry.previewRevision;
  const stream = "gallery-interactions";
  const state = sqliteState(),
    sql = state.storage.sql;
  // The schema immediately before editable comments and replies.
  sql.exec("CREATE TABLE gallery_stats_snapshot(id TEXT)");
  sql.exec("CREATE TABLE retired_accounts(id TEXT PRIMARY KEY)");
  sql.exec(
    "CREATE TABLE gallery_likes(entry_id TEXT,user_id TEXT,liked_at TEXT,hearts INTEGER,PRIMARY KEY(entry_id,user_id))",
  );
  sql.exec(
    "CREATE TABLE entry_reviews(id TEXT PRIMARY KEY,entry_id TEXT,preview_revision TEXT,reviewer_id TEXT,reviewer_name TEXT,verdict TEXT,flags TEXT,note TEXT,created_at TEXT,resolved_at TEXT,resolved_by TEXT,marks TEXT,visibility TEXT,device TEXT)",
  );
  sql.exec(
    "CREATE TABLE entry_review_replies(id TEXT PRIMARY KEY,review_id TEXT,target_id TEXT,reviewer_id TEXT,reviewer_name TEXT,note TEXT,reference_revision TEXT,created_at TEXT)",
  );
  const reader = () =>
    new ResourceReplica(state, "cn", "interactions", true, (ids) =>
      lookupAccounts(cn.env, ids, false),
    );
  let target = reader();
  const next = async () =>
    (
      await overseas.store.fetch(
        new Request("https://store/resource-sync/changes", {
          method: "POST",
          body: JSON.stringify({
            stream,
            after: target.status().received?.sequence ?? 0,
          }),
        }),
      )
    ).json();
  const deliver = async () => {
    const envelope = await next();
    const result = await target.receive(stream, envelope);
    expect(result.status, await result.clone().text()).toBe(200);
    return envelope;
  };
  expect((await overseas.call(base + "/like", "POST", "like")).status).toBe(
    200,
  );
  await deliver();
  const { review } = await (
    await overseas.call(
      reviews + "/commit",
      "POST",
      "overseas_" + crypto.randomUUID(),
      { kind: "comment", revision, note: "before" },
    )
  ).json();
  await deliver();
  const path = reviews + "/" + review.id;
  const reply = await overseas.call(
    path + "/replies/commit",
    "POST",
    "overseas_" + crypto.randomUUID(),
    { targetId: review.id, note: "reply" },
  );
  expect(reply.status).toBe(200);
  const previous = await deliver();
  const before = target.status().received;
  expect(
    (
      await overseas.call(path, "PATCH", "edit", {
        action: "edit",
        revision,
        note: "after",
      })
    ).status,
  ).toBe(200);
  const blocked = await next();
  expect(await (await target.receive(stream, blocked)).json()).toMatchObject({
    error: "resource-schema-newer",
  });
  target = reader();
  expect(target.status().received).toEqual(before);
  expect((await target.receive(stream, previous)).status).toBe(200);
  const rollback = target;
  for (const table of ["entry_reviews", "entry_review_replies"]) {
    sql.exec("ALTER TABLE " + table + " ADD COLUMN history TEXT DEFAULT '[]'");
    sql.exec("ALTER TABLE " + table + " ADD COLUMN inactive INTEGER DEFAULT 0");
  }
  sql.exec("ALTER TABLE entry_reviews ADD COLUMN pass_round INTEGER DEFAULT 0");
  target = reader();
  expect((await target.receive(stream, blocked)).status).toBe(200);
  const accepted = target.status().received;
  expect((await rollback.receive(stream, blocked)).status).toBe(409);
  expect(rollback.status().received).toEqual(accepted);
  expect((await reader().receive(stream, blocked)).status).toBe(200);
  expect(() => sql.exec("UPDATE entry_reviews SET note='forged'")).toThrow(
    "RESOURCE_SOURCE_READ_ONLY",
  );
  overseas.restart();
  const other = await signIn(auth.source.authDurable, "outsider@example.test");
  const forbidden = await overseas.route(
    new Request(ORIGIN + path, {
      method: "PATCH",
      headers: { origin: ORIGIN, cookie: other, "idempotency-key": "edit" },
      body: JSON.stringify({ action: "edit", revision, note: "forged" }),
    }),
  );
  expect(forbidden.status).toBe(403);
  expect(sql.exec("SELECT note FROM entry_reviews").toArray()).toEqual([
    { note: "after" },
  ]);
  expect(sql.exec("SELECT note FROM entry_review_replies").toArray()).toEqual([
    { note: "reply" },
  ]);
  expect(sql.exec("SELECT entry_id FROM gallery_likes").toArray()).toEqual([
    { entry_id: id },
  ]);
});

it("reconciles a lost deletion acknowledgement, keeping a concurrent reply and its nested target across regions", async () => {
  const { cn, overseas, publish, auth, loseNextReply, loseNextCatchup } =
    await pair();
  const entryId = await publish(overseas);
  const base = `/api/gallery/${entryId}`;
  const reviews = base + "/reviews";
  const revision = (await (await overseas.call(base)).json()).entry
    .previewRevision;
  const { review } = await (
    await cn.call(
      reviews + "/commit",
      "POST",
      "overseas_" + crypto.randomUUID(),
      {
        kind: "comment",
        revision,
        note: "old text",
        anchor: { kind: "device", side: "redraw", instanceId: "M2" },
      },
    )
  ).json();
  const path = reviews + "/" + review.id;
  const remove = { action: "delete", revision };
  const retry = () => cn.call(path, "PATCH", "delete-once", remove);
  const reader = await signIn(auth.source.authDurable, "reply@example.test");
  const reply = async (targetId: string, note: string) => {
    const result = await overseas.route(
      new Request(ORIGIN + path + "/replies/commit", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: reader,
          "idempotency-key": "cn_" + crypto.randomUUID(),
        },
        body: JSON.stringify({ targetId, note }),
      }),
    );
    expect(result.status).toBe(200);
    return (await result.json()).reply;
  };
  const peer = cn.env.RESOURCE_ACTION_PEER;
  cn.env.RESOURCE_ACTION_PEER = "";
  expect((await retry()).status).toBe(503);
  cn.env.RESOURCE_ACTION_PEER = peer;
  expect((await (await overseas.call(reviews)).json()).items[0].note).toBe(
    "old text",
  );
  loseNextReply();
  expect((await retry()).status).toBe(503);
  // The writer sees the deletion. The other region can still accept a
  // concurrent reply against its visible copy until it catches up.
  expect(
    (
      await overseas.call(
        path + "/replies/commit",
        "POST",
        "overseas_" + crypto.randomUUID(),
        { targetId: review.id, note: "Stale reply" },
      )
    ).status,
  ).toBe(404);
  const first = await reply(review.id, "private later");
  const second = await reply(first.id, "survives");
  loseNextCatchup();
  expect((await retry()).status).toBe(503);
  expect((await retry()).status).toBe(200);
  const replyPath = reviews + "/" + first.id;
  expect((await cn.call(replyPath, "PATCH", "not-mine", remove)).status).toBe(
    403,
  );
  const deleted = await overseas.route(
    new Request(ORIGIN + replyPath, {
      method: "PATCH",
      headers: {
        origin: ORIGIN,
        cookie: reader,
        "idempotency-key": "delete-reply",
      },
      body: JSON.stringify(remove),
    }),
  );
  expect(deleted.status).toBe(200);
  expect(
    (
      await cn.call(
        path + "/replies/commit",
        "POST",
        "cn_" + crypto.randomUUID(),
        { targetId: first.id, note: "Stale nested reply" },
      )
    ).status,
  ).toBe(404);
  for (const site of [overseas, cn]) {
    site.restart();
    const feed = await (await site.route(new Request(ORIGIN + reviews))).json();
    expect(JSON.stringify(feed)).not.toMatch(/old text|private later/);
    expect(feed.items[0].replies).toHaveLength(2);
    expect(feed.items).toMatchObject([
      {
        id: review.id,
        deleted: true,
        anchor: null,
        note: "",
        replies: expect.arrayContaining([
          expect.objectContaining({
            id: first.id,
            deleted: true,
            targetId: review.id,
            note: "",
          }),
          expect.objectContaining({
            id: second.id,
            targetId: first.id,
            note: "survives",
          }),
        ]),
      },
    ]);
    expect(
      (await (await site.call("/api/gallery/review/community/queue")).json())
        .entries[0].comments,
    ).toBe(0);
  }
  // Offline restore into a separate store from authenticated, exact-key pages.
  const restored = environment();
  Object.assign(overseas.env, { GALLERY_BACKUP_TOKEN: "isolated-review-test" });
  for (const [table, name, keys] of [
    ["galleryEntries", "gallery_entries", [entryId]],
    ["entryReviews", "entry_reviews", [review.id]],
    ["entryReviewReplies", "entry_review_replies", [first.id, second.id]],
  ] as const) {
    for (const key of keys) {
      const scope = table === "galleryEntries" ? "gallery" : "reviews";
      const url = `/api/gallery/maintenance/automated-backup?scope=${scope}&table=${table}&key=${encodeURIComponent(JSON.stringify([key]))}`;
      const archive = await overseas.route(
        new Request(ORIGIN + url, {
          headers: { authorization: "Bearer isolated-review-test" },
        }),
      );
      expect(archive.status).toBe(200);
      const [row] = (await archive.json()).rows;
      const columns = Object.keys(row);
      restored.gallerySql.exec(
        `INSERT INTO ${name} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
        ...Object.values(row),
      );
    }
  }
  const recovered = await route(restored, new Request(ORIGIN + reviews));
  expect(await recovered.json()).toEqual(
    await (await overseas.route(new Request(ORIGIN + reviews))).json(),
  );
});
it("catches up a superseded edit before reporting conflict to a stale region", async () => {
  const { cn, overseas, publish, loseNextReply } = await pair();
  const entryId = await publish(overseas);
  const base = `/api/gallery/${entryId}`;
  const reviews = base + "/reviews";
  const revision = (await (await overseas.call(base)).json()).entry
    .previewRevision;
  const { review } = await (
    await cn.call(
      reviews + "/commit",
      "POST",
      "overseas_" + crypto.randomUUID(),
      { kind: "comment", revision, note: "original" },
    )
  ).json();
  const path = reviews + "/" + review.id;
  const retry = () =>
    cn.call(path, "PATCH", "edit-once", {
      action: "edit",
      revision,
      note: "edited",
    });
  loseNextReply();
  expect((await retry()).status).toBe(503);
  expect(
    (
      await overseas.call(path, "PATCH", "remove", {
        action: "delete",
        revision,
      })
    ).status,
  ).toBe(200);
  expect((await retry()).status).toBe(409);
  const feed = await cn.route(new Request(ORIGIN + reviews));
  expect((await feed.json()).items).toEqual([]);
});

it("records one public reply on a device comment without counting it as feedback", async () => {
  const { overseas, publish, auth } = await pair();
  const entryId = await publish(overseas);
  const entryPath = `/api/gallery/${entryId}`;
  const reviews = entryPath + "/reviews";
  const { entry } = await (await overseas.call(entryPath)).json();
  const reader = await signIn(auth.source.authDurable, "reader@example.test");
  const report = await overseas.route(
    new Request(ORIGIN + reviews, {
      method: "POST",
      headers: { origin: ORIGIN, cookie: reader },
      body: JSON.stringify({
        revision: entry.previewRevision,
        kind: "comment",
        note: "Why is M3 so wide?",
        anchor: { kind: "device", side: "redraw", instanceId: "M3" },
      }),
    }),
  );
  expect(report.status).toBe(200);
  const { review } = await report.json();
  const replies = `${reviews}/${review.id}/replies`;
  const intent = await overseas.call(replies + "/intent", "POST");
  expect(intent.status).toBe(200);
  const { key } = await intent.json();
  const posted = await overseas.call(replies + "/commit", "POST", key, {
    targetId: review.id,
    note: "It is sized for the required transconductance.",
  });
  expect(posted.status).toBe(200);
  const { reply } = await posted.json();

  const list = await overseas.route(new Request(ORIGIN + reviews));
  expect((await list.json()).items).toEqual([
    expect.objectContaining({
      id: review.id,
      number: 1,
      anchor: { kind: "device", side: "redraw", instanceId: "M3", name: "M3" },
      replies: [
        expect.objectContaining({
          id: reply.id,
          targetId: review.id,
          note: "It is sized for the required transconductance.",
          mine: false,
        }),
      ],
    }),
  ]);
  const queue = await overseas.call("/api/gallery/review/community/queue");
  expect((await queue.json()).entries[0]).toMatchObject({
    issues: 0,
    comments: 1,
    passes: 0,
  });
});

it("retries a committed reply through another entrance and addresses that exact message", async () => {
  const { cn, overseas, publish, auth, loseNextReply } = await pair();
  const entryId = await publish(overseas);
  const reviews = `/api/gallery/${entryId}/reviews`;
  const { entry } = await (
    await overseas.call(`/api/gallery/${entryId}`)
  ).json();
  const reporter = await signIn(
    auth.source.authDurable,
    "reporter@example.test",
  );
  const cnReporter = await auth.connect(reporter);
  const report = await cn.route(
    new Request(ORIGIN + reviews + "/commit", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: cnReporter,
        "idempotency-key": "overseas_11111111-1111-4111-8111-111111111111",
      },
      body: JSON.stringify({
        revision: entry.previewRevision,
        kind: "issue",
        note: "Is this node meant to float?",
      }),
    }),
  );
  expect(report.status).toBe(200);
  const { review } = await report.json();
  const replies = `${reviews}/${review.id}/replies`;
  const intent = await cn.call(replies + "/intent", "POST");
  const { key } = await intent.json();
  const first = { targetId: review.id, note: "The node needs a bias path." };
  const post = () => overseas.call(replies + "/commit", "POST", key, first);
  const read = async (site: typeof cn) => {
    const response = await site.route(new Request(ORIGIN + reviews));
    return (await response.json()).items[0];
  };

  loseNextReply();
  expect(
    (
      await overseas.route(
        new Request(ORIGIN + replies + "/intent", {
          method: "POST",
          headers: { origin: ORIGIN },
        }),
      )
    ).status,
  ).toBe(401);

  expect((await post()).status).toBe(503);
  expect((await read(cn)).replies).toHaveLength(1);
  const retried = await post();
  expect(retried.status).toBe(200);
  const { reply } = await retried.json();
  expect(
    (await read(overseas)).replies.map((item: { id: string }) => item.id),
  ).toEqual([reply.id]);

  const addressed = await cn.route(
    new Request(ORIGIN + replies + "/commit", {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: cnReporter,
        "idempotency-key": "overseas_22222222-2222-4222-8222-222222222222",
      },
      body: JSON.stringify({ targetId: reply.id, note: "I can verify that." }),
    }),
  );
  expect(addressed.status).toBe(200);
  const next = (await addressed.json()).reply;
  for (const site of [cn, overseas]) {
    expect(await read(site)).toMatchObject({
      id: review.id,
      resolved: false,
      replies: [
        { id: reply.id, targetId: review.id, note: first.note },
        { id: next.id, targetId: reply.id, note: "I can verify that." },
      ],
    });
  }
});

it("preserves regional reply refusals through a reply-capable peer", async () => {
  const { cn, overseas, publish } = await pair();
  const entryId = await publish(cn);
  const path = `/api/gallery/${entryId}`;
  const { entry } = await (await cn.call(path)).json();
  const report = await cn.call(path + "/reviews", "POST", undefined, {
    revision: entry.previewRevision,
    kind: "comment",
    note: "Check the source connection.",
  });
  expect(report.status).toBe(200);
  const { review } = await report.json();
  const endpoint = `${path}/reviews/${review.id}/replies/commit`;
  const missingTarget = { targetId: "missing-reply", note: "Follow-up." };

  const local = await cn.call(
    endpoint,
    "POST",
    "cn_66666666-6666-4666-8666-666666666666",
    missingTarget,
  );
  expect(local.status).toBe(404);
  expect(await local.json()).toEqual({ error: "not-found" });

  // A peer with the reply protocol predates the checked review envelope.
  const peerFetch = globalThis.fetch;
  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (
        new URL(request.url).pathname === "/api/resource-actions/submission"
      ) {
        const wire = await request.clone().json();
        if ("reviewSubmission" in wire)
          return Response.json({ error: "invalid-command" }, { status: 400 });
      }
      return peerFetch(request);
    },
  );

  const remote = await overseas.call(
    endpoint,
    "POST",
    "cn_77777777-7777-4777-8777-777777777777",
    missingTarget,
  );
  expect(remote.status).toBe(404);
  expect(await remote.json()).toEqual({ error: "not-found" });
  const changed = await overseas.call(
    endpoint,
    "POST",
    "cn_88888888-8888-4888-8888-888888888888",
    {
      targetId: review.id,
      note: "This draft belongs to another account.",
      expectedReviewerId: "previous-viewer",
    },
  );
  expect(changed.status).toBe(409);
  expect(await changed.json()).toEqual({ error: "reviewer-changed" });
  const feed = await cn.call(path + "/reviews");
  expect((await feed.json()).items[0].replies ?? []).toEqual([]);
});

it("links to a published follow-up while the old issue keeps its revision and location", async () => {
  const { overseas, publish, auth } = await pair();
  const entryId = await publish(overseas);
  const path = `/api/gallery/${entryId}`;
  const reviews = path + "/reviews";
  const revision = async () =>
    (await (await overseas.call(path + "?summary=1")).json()).entry
      .previewRevision as string;
  const v1 = await revision();
  const checker = await signIn(auth.source.authDurable, "checker@example.test");
  const anchor = {
    kind: "device",
    side: "redraw",
    instanceId: "M3",
    name: "M3",
  };
  const report = await overseas.route(
    new Request(ORIGIN + reviews, {
      method: "POST",
      headers: { cookie: checker, origin: ORIGIN },
      body: JSON.stringify({
        revision: v1,
        kind: "issue",
        anchor,
        note: "M3 needs a bulk connection.",
      }),
    }),
  );
  expect(report.status).toBe(200);
  const { review } = await report.json();
  const update = async (name: string, secondResistorX: number) => {
    const response = await overseas.call(
      path,
      "PUT",
      name.replaceAll(" ", "-"),
      {
        name,
        projectText: wiredProjectText(name, secondResistorX),
      },
    );
    expect(response.status).toBe(200);
    return revision();
  };
  const v2 = await update("Bulk connection added", 240);
  expect(v2).not.toBe(v1);
  const v2Preview = await (await overseas.call(path + "/preview.svg")).text();

  const replies = `${reviews}/${review.id}/replies`;
  const intent = await overseas.call(replies + "/intent", "POST");
  const { key } = await intent.json();
  const posted = await overseas.call(replies + "/commit", "POST", key, {
    targetId: review.id,
    note: "The published drawing ties M3 bulk to VSS.",
    referenceRevision: v2,
  });
  expect(posted.status).toBe(200);
  expect((await posted.json()).reply.referenceRevision).toBe(v2);

  const v3 = await update("Bias source added", 280);
  expect(v3).not.toBe(v2);
  const visible = await overseas.route(new Request(ORIGIN + reviews));
  expect((await visible.json()).items).toMatchObject([
    {
      id: review.id,
      revision: v1,
      current: false,
      anchor,
      resolved: false,
      replies: [{ targetId: review.id, referenceRevision: v2 }],
    },
  ]);

  const available = await overseas.route(
    new Request(ORIGIN + reviews + "/versions"),
  );
  expect(await available.json()).toEqual({ revisions: [v3, v2] });

  const evidence = await overseas.route(
    new Request(ORIGIN + `${reviews}/versions/${v2}/preview.svg`),
  );
  expect(evidence.status).toBe(200);
  expect(evidence.headers.get("content-type")).toContain("image/svg+xml");
  expect(await evidence.text()).toBe(v2Preview);
});

it("keeps blind conversations visible to the same readers on the standalone entrance", async () => {
  const env = environment();
  const maker = await makerOf(env);
  const outsider = await signIn(env.authDurable, "outsider@example.test");
  const entryId = await submitOne(env, "Blind Review fixture", {
    cookie: maker,
  });
  const entryPath = `/api/gallery/${entryId}`;
  const reviews = entryPath + "/reviews";
  const call = async (
    path: string,
    cookie: string | null,
    init: RequestInit = {},
  ) => {
    const headers = new Headers(init.headers);
    headers.set("origin", ORIGIN);
    if (cookie) headers.set("cookie", cookie);
    const request = new Request(ORIGIN + path, { ...init, headers });
    return (
      (await routeRegionalSubmissions(request, env)) ?? route(env, request)
    );
  };
  const { entry } = await (await call(entryPath, maker)).json();
  // A stored review from before publication of feedback.
  env.gallerySql.exec(
    `INSERT INTO entry_reviews
      (id, entry_id, preview_revision, reviewer_id, reviewer_name, verdict, note, created_at)
     VALUES ('blind-issue', ?, ?, 'former-reviewer', 'Former reviewer', 'issue',
       'Private review evidence', '2026-11-01T00:00:00.000Z')`,
    entryId,
    entry.previewRevision,
  );

  const replies = reviews + "/blind-issue/replies";
  const request = async (
    cookie: string,
    note: string,
    targetId = "blind-issue",
  ) => {
    const intent = await call(replies + "/intent", cookie, { method: "POST" });
    expect(intent.status).toBe(200);
    const { key } = await intent.json();
    return call(replies + "/commit", cookie, {
      method: "POST",
      headers: { "idempotency-key": key },
      body: JSON.stringify({ targetId, note }),
    });
  };
  expect((await request(outsider, "Guessed ID")).status).toBe(404);
  const privateReply = await request(
    maker,
    "I can reproduce the private finding.",
  );
  expect(privateReply.status).toBe(200);
  for (const reader of [null, outsider]) {
    const feed = await call(reviews, reader);
    expect((await feed.json()).items).toEqual([]);
  }
  const feed = await call(reviews, maker);
  expect((await feed.json()).items).toMatchObject([
    {
      id: "blind-issue",
      public: false,
      resolved: false,
      replies: [
        {
          note: "I can reproduce the private finding.",
          targetId: "blind-issue",
        },
      ],
    },
  ]);

  const publicComment = await call(reviews, maker, {
    method: "POST",
    body: JSON.stringify({
      revision: entry.previewRevision,
      kind: "comment",
      note: "This comment is for the whole drawing.",
    }),
  });
  expect(publicComment.status).toBe(200);
  const { review } = await publicComment.json();
  const unrelated = await request(maker, "Different conversation", review.id);
  expect(unrelated.status).toBe(404);
  const wrongAccount = await call(
    `${reviews}/${review.id}/replies/commit`,
    outsider,
    {
      method: "POST",
      headers: { "idempotency-key": "previous-account-reply" },
      body: JSON.stringify({
        targetId: review.id,
        note: "This draft belongs to another account.",
        expectedReviewerId: "previous-viewer",
      }),
    },
  );
  expect(wrongAccount.status).toBe(409);
  expect(await wrongAccount.json()).toEqual({ error: "reviewer-changed" });
  const commentReply = await call(
    `${reviews}/${review.id}/replies/commit`,
    outsider,
    {
      method: "POST",
      headers: { "idempotency-key": "whole-drawing-comment-reply" },
      body: JSON.stringify({ targetId: review.id, note: "That makes sense." }),
    },
  );
  expect(commentReply.status).toBe(200);
  const { reply: wholeDrawingReply } = await commentReply.json();
  const publicFeed = await call(reviews, null);
  expect((await publicFeed.json()).items).toMatchObject([
    {
      id: review.id,
      anchor: null,
      replies: [{ targetId: review.id, note: "That makes sense." }],
    },
  ]);
  env.GALLERY_BACKUP_TOKEN = "review-backup-test";
  const archive = await call(
    `/api/gallery/maintenance/automated-backup?scope=reviews&table=entryReviewReplies&key=${encodeURIComponent(JSON.stringify([wholeDrawingReply.id]))}`,
    null,
    { headers: { authorization: "Bearer review-backup-test" } },
  );
  expect(archive.status).toBe(200);
  expect((await archive.json()).rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        review_id: review.id,
        target_id: review.id,
        note: "That makes sense.",
      }),
    ]),
  );
});

it("keeps ordinary reviews compatible while retaining new reply snapshots through a regional upgrade", async () => {
  const { cn, overseas, publish } = await pair();
  const entryId = await publish(cn);
  const path = `/api/gallery/${entryId}`;
  const reviews = path + "/reviews";
  const { entry } = await (await cn.call(path)).json();
  const report = await cn.call(reviews, "POST", undefined, {
    revision: entry.previewRevision,
    kind: "comment",
    note: "Original comment.",
  });
  expect(report.status).toBe(200);
  const { review } = await report.json();
  const post = await cn.call(
    `${reviews}/${review.id}/replies/commit`,
    "POST",
    "cn_44444444-4444-4444-8444-444444444444",
    { targetId: review.id, note: "Reply after the upgrade." },
  );
  expect(post.status).toBe(200);

  const stream = "/api/resource-sync/gallery-interactions/changes";
  const pull = async (after: number) =>
    (await (
      await cn.route(
        new Request(ORIGIN + stream + `?after=${after}`, {
          headers: { authorization: "Bearer cn-sync" },
        }),
      )
    ).json()) as { payload: string; digest: string };
  const push = (envelope: object) =>
    overseas.route(
      new Request(ORIGIN + stream, {
        method: "POST",
        headers: { authorization: "Bearer source-sync" },
        body: JSON.stringify(envelope),
      }),
    );

  const root = await pull(0);
  const rootEvent = JSON.parse(root.payload);
  expect(rootEvent.schema.map(({ name }: { name: string }) => name)).toEqual([
    "gallery_likes",
    "entry_reviews",
  ]);
  expect((await push(root)).status).toBe(200);

  const reply = await pull(rootEvent.sequence);
  const event = JSON.parse(reply.payload);
  // The previous release reads the same journal while it lacks the reply table.
  const legacyPayload = JSON.stringify({
    ...event,
    schema: event.schema.slice(0, 2),
    rows: event.rows.slice(0, 2),
  });
  expect(
    (await push({ payload: legacyPayload, digest: sha256Hex(legacyPayload) }))
      .status,
  ).toBe(409);
  // Restore the durable stream position left after a pair of rolled-back nodes
  // accepted the old envelope. The older writer installed only the old triggers.
  overseas.sql.exec(
    "INSERT OR REPLACE INTO interaction_replica_peer VALUES (1, ?, ?)",
    event.epoch,
    event.sequence,
  );
  overseas.sql.exec(
    "INSERT INTO interaction_replica_receipts VALUES (?, ?)",
    event.sequence,
    sha256Hex(legacyPayload),
  );
  for (const family of ["guard", "change"])
    for (const operation of ["INSERT", "UPDATE", "DELETE"])
      cn.sql.exec(
        `DROP TRIGGER interaction_${family}_entry_review_replies_${operation}`,
      );
  cn.restart();

  const replayed = await pull(event.sequence);
  const replay = JSON.parse(replayed.payload);
  expect(replay.id).toBe(event.id);
  expect(replay.sequence).toBeGreaterThan(event.sequence);
  expect((await push(replayed)).status).toBe(200);
  const visible = await overseas.route(new Request(ORIGIN + reviews));
  expect((await visible.json()).items).toMatchObject([
    {
      id: review.id,
      replies: [{ targetId: review.id, note: "Reply after the upgrade." }],
    },
  ]);
});
