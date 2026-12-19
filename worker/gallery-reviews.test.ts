// Reviews of Gallery drawings: public comments, issues and passes per
// version; reviews from the blind era stay with their old readers.

import { describe, expect, it, vi } from "vitest";
import {
  ORIGIN,
  environment,
  makerOf,
  ownerAccountOf,
  projectText,
  route,
  signIn,
  submitOne,
  wiredProjectText,
  type Harness,
} from "./gallery.test-support";

interface Item {
  id: string;
  kind: string;
  number: number | null;
  current: boolean;
  public: boolean;
  mine: boolean;
  flags: string[];
  note: string;
  anchor: unknown;
  resolved: boolean;
}
interface Card {
  id: string;
  reviews: number;
  issues: number;
  comments: number;
  passes: number;
  tags: string[];
  own?: boolean;
  outcome?: string;
  mine: { kind: string; current: boolean } | null;
}

async function drawing(env: Harness) {
  const maker = await makerOf(env);
  const id = await submitOne(env, "Two-stage OTA", { cookie: maker });
  const call = (path: string, cookie: string | null, init: RequestInit = {}) =>
    route(
      env,
      new Request(`${ORIGIN}${path}`, {
        ...init,
        headers: {
          ...init.headers,
          Origin: ORIGIN,
          ...(cookie ? { Cookie: cookie } : {}),
        },
      }),
    );
  const read = async <T>(response: Response | Promise<Response>) =>
    (await (await response).json()) as T;
  const revisionOf = async (entry: string) =>
    (
      await read<{ entry: { previewRevision: string } }>(
        call(`/api/gallery/${entry}?summary=1`, maker),
      )
    ).entry.previewRevision;
  const post = (entry: string, cookie: string | null, body: object) =>
    call(`/api/gallery/${entry}/reviews`, cookie, {
      method: "POST",
      body: JSON.stringify(body),
    });
  const postAt = async (
    when: number,
    entry: string,
    cookie: string,
    body: object,
  ) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(when);
      return await post(entry, cookie, body);
    } finally {
      vi.useRealTimers();
    }
  };
  const items = async (entry: string, cookie: string | null) =>
    (
      await read<{ items: Item[] }>(
        call(`/api/gallery/${entry}/reviews`, cookie),
      )
    ).items;
  const card = async (cookie: string | null, scope = "community") =>
    (
      await read<{ entries: Card[] }>(
        call(`/api/gallery/review/${scope}/queue`, cookie),
      )
    ).entries.find((entry) => entry.id === id)!;
  const change = (
    message: string,
    cookie: string | null,
    body: object,
    key: string = crypto.randomUUID(),
    reviewer?: string,
  ) =>
    call(`/api/gallery/${id}/reviews/${message}`, cookie, {
      method: "PATCH",
      headers: {
        "idempotency-key": key,
        ...(reviewer ? { "x-canvas-reviewer": reviewer } : {}),
      },
      body: JSON.stringify(body),
    });
  return {
    maker,
    id,
    call,
    read,
    revisionOf,
    post,
    postAt,
    items,
    card,
    change,
  };
}

describe("reviews of Gallery drawings", () => {
  it("withdrawing judgments updates the author, Owner and statistics without resolving or transferring to another revision", async () => {
    const env = environment();
    const { maker, id, postAt, items, revisionOf, card, change, call } =
      await drawing(env);
    const owner = await ownerAccountOf(env);
    const reporter = await signIn(env.authDurable, "reporter@example.com");
    const revision = await revisionOf(id);
    let submittedAt = Date.now();
    const submit = async (kind: string, version = revision) =>
      (
        await (
          await postAt(submittedAt++, id, reporter, {
            kind,
            revision: version,
            note: kind === "pass" ? "" : "open",
          })
        ).json()
      ).review.id;
    const issue = await submit("issue");
    const pass = await submit("pass");
    const withdraw = { action: "withdraw", revision };
    expect(await card(maker)).toMatchObject({
      outcome: "flagged",
      issues: 1,
      passes: 1,
    });
    for (const actor of [maker, owner, null])
      expect((await change(issue, actor, withdraw)).status).toBe(
        actor ? 403 : 401,
      );
    expect((await change(issue, reporter, withdraw)).status).toBe(200);
    expect(await card(maker)).toMatchObject({
      outcome: "passed",
      issues: 0,
      passes: 1,
      reviews: 1,
    });
    expect(await items(id, null)).toMatchObject([
      { id: issue, withdrawn: true, resolved: false, note: "open" },
      { id: pass },
    ]);
    expect((await change(issue, owner, { resolved: true })).ok).toBe(false);
    expect(
      await (await call("/api/gallery/review/community/issues", owner)).json(),
    ).toEqual({ issues: [], disputed: [] });
    for (let attempt = 0; attempt < 2; attempt++)
      expect((await change(pass, reporter, withdraw, "same")).status).toBe(200);
    expect(await card(reporter)).toMatchObject({
      reviews: 0,
      passes: 0,
      mine: null,
    });
    expect(await card(maker)).not.toHaveProperty("outcome");
    const second = await submit("pass");
    expect(second).not.toBe(pass);
    expect(await submit("pass")).toBe(second);
    expect(
      await (await call("/api/gallery/review/community/people", owner)).json(),
    ).toMatchObject({ people: [{ reviews: 1, issues: 0, passes: 1 }] });
    const resolved = await submit("issue");
    expect((await change(resolved, owner, { resolved: true })).status).toBe(
      200,
    );
    expect((await change(resolved, reporter, withdraw)).status).toBe(409);
    await call(`/api/gallery/${id}`, maker, {
      method: "PUT",
      body: JSON.stringify({
        name: "Updated",
        projectText: wiredProjectText("Updated", 260),
      }),
    });
    const latest = await revisionOf(id);
    expect(latest).not.toBe(revision);
    const current = await submit("pass", latest);
    expect(
      (await change(second, reporter, { ...withdraw, revision: latest }))
        .status,
    ).toBe(409);
    expect((await change(second, reporter, withdraw)).status).toBe(200);
    expect(await card(maker)).toMatchObject({
      outcome: "passed",
      passes: 1,
      reviews: 1,
    });
    expect(
      (await items(id, null)).filter((item) => item.kind === "pass"),
    ).toMatchObject([{ id: current }]);
  });
  it("puts each wall card's open issues and comments at its current version on the card, and on the circuit read alone", async () => {
    const env = environment();
    const { maker, id, post, revisionOf, change, call, read } =
      await drawing(env);
    const owner = await ownerAccountOf(env);
    const reporter = await signIn(env.authDurable, "reporter@example.com");
    // A link reads the circuit alone, and shows the counts of its card.
    const wallCard = async () => {
      const card = (
        await read<{ entries: { id: string; feedback?: unknown }[] }>(
          call("/api/gallery?source=community", null),
        )
      ).entries.find((entry) => entry.id === id)!;
      const alone = (
        await read<{ entry: { feedback?: unknown } }>(
          call(`/api/gallery/${id}?summary=1`, null),
        )
      ).entry;
      expect(alone.feedback).toEqual(card.feedback);
      return card;
    };
    expect(await wallCard()).not.toHaveProperty("feedback");
    const revision = await revisionOf(id);
    const write = async (cookie: string, kind: string, note = "seen") =>
      (
        await read<{ review: { id: string } }>(
          post(id, cookie, { revision, kind, note }),
        )
      ).review.id;
    const issue = await write(reporter, "issue");
    const comment = await write(maker, "comment");
    await write(reporter, "pass", "");
    expect((await wallCard()).feedback).toEqual({ issues: 1, comments: 1 });
    expect((await change(issue, owner, { resolved: true })).status).toBe(200);
    expect(
      (await change(comment, maker, { action: "delete", revision })).status,
    ).toBe(200);
    expect(await wallCard()).not.toHaveProperty("feedback");
    await write(reporter, "comment");
    expect((await wallCard()).feedback).toEqual({ issues: 0, comments: 1 });
    await call(`/api/gallery/${id}`, maker, {
      method: "PUT",
      body: JSON.stringify({
        name: "Updated",
        projectText: wiredProjectText("Updated", 260),
      }),
    });
    expect(await wallCard()).not.toHaveProperty("feedback");
  });
  it("does not refund the daily limit when a comment disappears", async () => {
    const env = environment();
    const { maker, id, revisionOf, post, change } = await drawing(env);
    const revision = await revisionOf(id);
    const draft = { revision, kind: "comment", note: "Today's comment" };
    const { review } = await (await post(id, maker, draft)).json();
    // Seed the other 299 comments from today's fixture.
    env.gallerySql.exec(
      `INSERT INTO entry_reviews (id,entry_id,preview_revision,reviewer_id,reviewer_name,verdict,visibility,note,created_at)
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<299)
      SELECT 'fixture-'||x,entry_id,preview_revision,reviewer_id,reviewer_name,verdict,visibility,note,created_at FROM n,entry_reviews WHERE id=?`,
      review.id,
    );
    expect(
      (await change(review.id, maker, { action: "delete", revision })).status,
    ).toBe(200);
    expect((await post(id, maker, draft)).status).toBe(429);
  });
  it("redacts deleted comments, preserves numbers and allows a brief Undo bound to one deletion", async () => {
    const env = environment();
    const { maker, id, postAt, items, revisionOf, card, change, call } =
      await drawing(env);
    const revision = await revisionOf(id);
    let submittedAt = Date.now();
    const comment = async (note: string) =>
      (
        await (
          await postAt(submittedAt++, id, maker, {
            revision,
            kind: "comment",
            note,
          })
        ).json()
      ).review.id;
    const first = await comment("secret");
    const next = await comment("kept");
    const remove = { action: "delete", revision };
    const undo = { action: "undo", revision, deletion: "remove" };
    expect((await change(first, maker, remove, "remove")).status).toBe(200);
    expect(await items(id, null)).toMatchObject([{ id: next, number: 2 }]);
    expect(await card(null)).toMatchObject({ comments: 1 });
    expect(
      (await (await call("/api/gallery/review/community/people", maker)).json())
        .people,
    ).toMatchObject([{ comments: 1 }]);
    expect((await change(first, maker, undo)).status).toBe(200);
    expect(await items(id, null)).toMatchObject([
      { id: first, number: 1, note: "secret" },
      { id: next, number: 2 },
    ]);
    expect((await change(first, maker, remove, "remove")).status).toBe(409);
    expect((await change(first, maker, remove, "again")).status).toBe(200);
    expect((await change(first, maker, undo)).status).toBe(409);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 60000);
      expect(
        (await change(first, maker, { ...undo, deletion: "again" })).status,
      ).toBe(409);
    } finally {
      vi.useRealTimers();
    }
    expect(JSON.stringify(await items(id, null))).not.toContain("secret");
  });
  it("only the writer edits a public comment, retaining its revision, number and location", async () => {
    const env = environment();
    const { maker, id, post, items, revisionOf, card, change } =
      await drawing(env);
    const writer = await signIn(env.authDurable, "writer@example.com");
    const other = await signIn(env.authDurable, "other@example.com");
    const owner = await ownerAccountOf(env);
    const revision = await revisionOf(id);
    const anchor = {
      kind: "device",
      side: "redraw",
      instanceId: "M1",
      name: "M1",
    };
    const { review } = await (
      await post(id, writer, {
        revision,
        kind: "comment",
        note: "first",
        anchor,
      })
    ).json();
    const edit = { action: "edit", revision, note: "corrected" };
    for (const actor of [maker, other, owner, null])
      expect((await change(review.id, actor, edit)).status).toBe(
        actor ? 403 : 401,
      );
    expect(
      (await change(review.id, writer, edit, "switch", "another")).status,
    ).toBe(409);
    expect(
      (await change(review.id, writer, { ...edit, revision: "wrong" })).status,
    ).toBe(409);
    expect(
      (await change(review.id, writer, { ...edit, note: " " })).status,
    ).toBe(400);
    expect((await change(review.id, writer, edit, "once")).status).toBe(200);
    expect((await change(review.id, writer, edit, "once")).status).toBe(200);
    expect(
      (await change(review.id, writer, { ...edit, note: "again" }, "once"))
        .status,
    ).toBe(409);
    expect(await items(id, null)).toMatchObject([
      {
        id: review.id,
        revision,
        number: 1,
        anchor,
        note: "corrected",
        edited: true,
      },
    ]);
    expect(await card(null)).toMatchObject({
      comments: 1,
      issues: 0,
      passes: 0,
    });
  });
  it("includes sort and netlist metadata without drawing contents in the public queue", async () => {
    const { id, call, read, card } = await drawing(environment());
    const { entry } = await read<{
      entry: { createdAt: string; netlistable: boolean };
    }>(call(`/api/gallery/${id}?summary=1`, null));
    const work = await card(null);
    expect(work).toMatchObject({
      createdAt: entry.createdAt,
      netlistable: entry.netlistable,
    });
    expect(JSON.stringify(work).length).toBeLessThan(500);
  });
  it("keeps the source image revision of a box through public review reads", async () => {
    const { id, maker, revisionOf, post, items } = await drawing(environment());
    const anchor = {
      kind: "box",
      side: "original",
      x: 0.1,
      y: 0.1,
      w: 0.2,
      h: 0.2,
      imageRevision: "f1a273648596b0cd",
    };
    const response = await post(id, maker, {
      revision: await revisionOf(id),
      kind: "comment",
      note: "Connection on the reference.",
      anchor,
    });
    expect(response.status).toBe(200);
    expect((await items(id, null))[0]?.anchor).toEqual(anchor);
  });
  it("publishes numbered comments and issues and one pass a person a version, readable signed out", async () => {
    const env = environment();
    const { maker, id, call, read, revisionOf, post, postAt, items, card } =
      await drawing(env);
    const owner = await ownerAccountOf(env);
    const reader = await signIn(env.authDurable, "reader@example.com");
    const checker = await signIn(env.authDurable, "checker@example.com");
    env.gallerySql.exec(
      "UPDATE gallery_entries SET tags = ',amplifier,diff-pair,' WHERE id = ?",
      id,
    );
    const revision = await revisionOf(id);

    // Signed out, the drawing's feedback and the queue read; nothing writes.
    expect(await read(call(`/api/gallery/${id}/reviews`, null))).toEqual({
      revision,
      items: [],
      fixes: [],
    });
    expect(await card(null)).toMatchObject({
      reviews: 0,
      issues: 0,
      comments: 0,
      passes: 0,
      tags: ["amplifier", "diff-pair"],
      mine: null,
    });
    expect(
      (await post(id, null, { revision, kind: "comment", note: "Hi" })).status,
    ).toBe(401);
    expect(
      (await call("/api/gallery/review/community/people", null)).status,
    ).toBe(401);

    // A comment says something; an issue says something or names a reason;
    // a pass carries neither reasons nor a place. Places are a box inside
    // its picture or a device on one side.
    for (const body of [
      { revision, kind: "comment", note: " " },
      { revision, kind: "comment", note: "Hi", flags: ["ugly"] },
      { revision, kind: "issue", note: "" },
      { revision, kind: "issue", flags: ["blurry"] },
      { revision, kind: "pass", flags: ["ugly"] },
      {
        revision,
        kind: "pass",
        anchor: {
          kind: "device",
          side: "redraw",
          instanceId: "M1",
          name: "M1",
        },
      },
      {
        revision,
        kind: "issue",
        note: "Gap",
        anchor: { kind: "box", side: "left", x: 0, y: 0, w: 0.5, h: 0.5 },
      },
      {
        revision,
        kind: "issue",
        note: "Gap",
        anchor: { kind: "box", side: "redraw", x: 0.8, y: 0, w: 0.5, h: 0.5 },
      },
      {
        revision,
        kind: "issue",
        note: "Reference gap",
        anchor: {
          kind: "box",
          side: "original",
          x: 0.1,
          y: 0.1,
          w: 0.2,
          h: 0.2,
          imageRevision: "not-an-image-revision",
        },
      },
      {
        revision,
        kind: "issue",
        note: "Gap",
        anchor: { kind: "device", side: "redraw", instanceId: "" },
      },
      { revision, kind: "verdict", note: "Gap" },
      // A cached page's boxes, each inside its picture.
      {
        revision,
        verdict: "issue",
        note: "Gap",
        marks: [{ side: "redraw", x: 0.9, y: 0, w: 0.5, h: 0.5 }],
      },
      { revision, verdict: "issue", note: "Gap", marks: "box" },
    ])
      expect((await post(id, reader, body)).status).toBe(400);
    expect(
      await read(
        post(id, reader, { revision: "old", kind: "comment", note: "Hi" }),
      ),
    ).toEqual({ error: "stale", previewRevision: revision });
    // Its author explains but does not judge their own drawing.
    expect(await read(post(id, maker, { revision, kind: "pass" }))).toEqual({
      error: "own-entry",
    });
    expect(
      (await post(id, maker, { revision, kind: "issue", note: "Mine" })).status,
    ).toBe(403);

    // Numbering uses the recorded time, so give these writes distinct times.
    const now = Date.now();
    const comment = await read<{ review: Item }>(
      postAt(now, id, reader, {
        revision,
        kind: "comment",
        note: "Why is M1 this wide?",
        anchor: {
          kind: "device",
          side: "redraw",
          instanceId: "M1",
          name: "M1",
        },
      }),
    );
    expect(comment.review).toMatchObject({
      kind: "comment",
      number: 1,
      current: true,
      public: true,
      mine: true,
      flags: [],
      anchor: { kind: "device", side: "redraw", instanceId: "M1", name: "M1" },
    });
    const issue = await read<{ review: Item }>(
      postAt(now + 1000, id, checker, {
        revision,
        kind: "issue",
        note: "Wide gaps between the stages.",
        anchor: {
          kind: "box",
          side: "redraw",
          x: 0.1,
          y: 0.2,
          w: 0.30004,
          h: 0.2,
        },
      }),
    );
    expect(issue.review).toMatchObject({
      kind: "issue",
      number: 2,
      flags: [],
      anchor: { kind: "box", side: "redraw", x: 0.1, y: 0.2, w: 0.3, h: 0.2 },
    });
    expect(
      (
        await postAt(now + 2000, id, maker, {
          revision,
          kind: "comment",
          note: "Fixed next.",
        })
      ).status,
    ).toBe(200);
    const pass = await read<{ review: Item }>(
      postAt(now + 3000, id, owner, {
        revision,
        kind: "pass",
        note: "Checked the wiring.",
      }),
    );
    expect(pass.review).toMatchObject({
      kind: "pass",
      number: null,
      anchor: null,
    });
    // One pass a person a version: passing again answers the same pass.
    expect(
      (
        await read<{ review: Item }>(
          postAt(now + 3500, id, owner, { revision, kind: "pass" }),
        )
      ).review.id,
    ).toBe(pass.review.id);
    // A cached page still says `verdict` and its reasons, and sends a box
    // as `marks`.
    expect(
      (
        await read<{ review: Item }>(
          postAt(now + 4000, id, reader, {
            revision,
            verdict: "issue",
            flags: ["ugly"],
            marks: [{ side: "redraw", x: 0.5, y: 0.5, w: 0.1, h: 0.1 }],
          }),
        )
      ).review,
    ).toMatchObject({
      kind: "issue",
      number: 4,
      flags: ["ugly"],
      public: true,
      anchor: { kind: "box", side: "redraw", x: 0.5, y: 0.5, w: 0.1, h: 0.1 },
    });

    // Everyone reads the same list, comments and issues numbered in posting
    // order.
    const seen = await items(id, null);
    const numbered = (list: Item[]) =>
      list
        .filter((item) => item.number !== null)
        .sort((a, b) => a.number! - b.number!)
        .map((item) => [item.kind, item.number, item.mine]);
    expect(numbered(seen)).toEqual([
      ["comment", 1, false],
      ["issue", 2, false],
      ["comment", 3, false],
      ["issue", 4, false],
    ]);
    expect(seen.filter((item) => item.kind === "pass")).toHaveLength(1);
    expect(numbered(await items(id, checker))).toEqual([
      ["comment", 1, false],
      ["issue", 2, true],
      ["comment", 3, false],
      ["issue", 4, false],
    ]);
    // Cards count the current version's open issues, comments and passes.
    expect(await card(null)).toMatchObject({
      reviews: 3,
      issues: 2,
      comments: 2,
      passes: 1,
    });
    expect(await card(reader)).toMatchObject({
      mine: { kind: "issue", current: true },
    });
    expect(await card(maker)).toMatchObject({ own: true, outcome: "flagged" });

    // Only an issue's author changes its reasons; a comment takes none.
    const retag = (cookie: string, review: string, flags: unknown) =>
      call(`/api/gallery/${id}/reviews/${review}`, cookie, {
        method: "PATCH",
        body: JSON.stringify({ flags }),
      });
    expect((await retag(reader, issue.review.id, ["wiring"])).status).toBe(403);
    expect((await retag(checker, issue.review.id, ["blurry"])).status).toBe(
      400,
    );
    expect((await retag(reader, comment.review.id, ["wiring"])).status).toBe(
      404,
    );
    expect(
      (await retag(checker, issue.review.id, ["wiring", "loose"])).status,
    ).toBe(200);
    expect(
      (await items(id, null)).find((item) => item.number === 2),
    ).toMatchObject({ flags: ["wiring", "loose"] });

    // The Owner lists open issues and disputes and resolves an issue.
    expect(
      (await call("/api/gallery/review/community/issues", reader)).status,
    ).toBe(403);
    expect(
      await read(call("/api/gallery/review/community/issues", owner)),
    ).toMatchObject({
      issues: [{ kind: "issue" }, { kind: "issue" }],
      disputed: [id],
    });
    for (const review of [
      issue.review.id,
      seen.find((item) => item.number === 4)!.id,
    ])
      expect(
        (
          await call(`/api/gallery/${id}/reviews/${review}`, owner, {
            method: "PATCH",
            body: JSON.stringify({ resolved: true }),
          })
        ).status,
      ).toBe(200);
    expect(await card(null)).toMatchObject({
      issues: 0,
      comments: 2,
      passes: 1,
    });
    expect(
      (await items(id, null)).filter((item) => item.kind === "issue"),
    ).toEqual([
      expect.objectContaining({ id: issue.review.id, resolved: true }),
      expect.objectContaining({ id: expect.any(String), resolved: true }),
    ]);
    expect(await card(maker)).toMatchObject({ outcome: "passed" });
    expect(
      await read(call("/api/gallery/review/community/people", reader)),
    ).toMatchObject({
      people: expect.arrayContaining([
        expect.objectContaining({
          reviews: 1,
          passes: 0,
          issues: 1,
          comments: 1,
        }),
        expect.objectContaining({
          reviews: 1,
          passes: 1,
          issues: 0,
          comments: 0,
        }),
      ]),
    });

    // A new version starts its own count; the old feedback stays, no longer
    // current, and a fix of it is the author's.
    await call(`/api/gallery/${id}`, maker, {
      method: "PUT",
      body: JSON.stringify({
        name: "Two-stage OTA",
        projectText: wiredProjectText("Two-stage OTA"),
      }),
    });
    const next = await revisionOf(id);
    expect(next).not.toBe(revision);
    expect(await card(null)).toMatchObject({
      reviews: 0,
      issues: 0,
      comments: 0,
      passes: 0,
    });
    expect(
      (await items(id, null)).every((item) => item.current === false),
    ).toBe(true);
    expect(
      (
        await read<{ review: Item }>(
          post(id, reader, {
            revision: next,
            kind: "comment",
            note: "Better.",
          }),
        )
      ).review.number,
    ).toBe(5);
  });

  it("keeps blind-era reviews to their old readers and out of the public counts", async () => {
    const env = environment();
    const { maker, id, call, read, revisionOf, post, items, card, change } =
      await drawing(env);
    const owner = await ownerAccountOf(env);
    const reader = await signIn(env.authDurable, "reader@example.com");
    const checker = await signIn(env.authDurable, "checker@example.com");
    const revision = await revisionOf(id);
    // A review written before reviews were public.
    env.gallerySql.exec(
      `INSERT INTO entry_reviews (id, entry_id, preview_revision, reviewer_id,
         reviewer_name, verdict, flags, note, marks, created_at)
       VALUES ('blind-one', ?, ?, 'someone', 'Someone', 'issue', 'wiring',
         'Broken connection', '[{"side":"redraw","x":0.1,"y":0.1,"w":0.2,"h":0.2}]',
         '2026-11-01T00:00:00.000Z')`,
      id,
      revision,
    );
    for (const actor of [reader, owner, maker])
      expect(
        (await change("blind-one", actor, { action: "withdraw", revision }))
          .status,
      ).toBe(404);
    const blind = expect.objectContaining({
      id: "blind-one",
      public: false,
      number: null,
      flags: ["wiring"],
      anchor: { kind: "box", side: "redraw", x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
    });

    // It counts as a review, but no public count shows its verdict.
    expect(await card(null)).toMatchObject({ reviews: 1, issues: 0 });
    expect(await items(id, null)).toEqual([]);
    expect(await items(id, reader)).toEqual([]);
    // A comment is no judgment: it does not open the blind reviews.
    await post(id, reader, { revision, kind: "comment", note: "Looking." });
    expect((await items(id, reader)).map((item) => item.id)).not.toContain(
      "blind-one",
    );
    // One's own issue or pass of the version, authorship and the Owner do.
    await post(id, checker, { revision, kind: "pass" });
    // A blind reviewer who reviews the version again in public counts once.
    const checkerId = env.gallerySql
      .exec<{ reviewer_id: string }>(
        "SELECT reviewer_id FROM entry_reviews WHERE visibility = 'public' AND verdict = 'pass'",
      )
      .one().reviewer_id;
    env.gallerySql.exec(
      `INSERT INTO entry_reviews (id, entry_id, preview_revision, reviewer_id,
         reviewer_name, verdict, created_at)
       VALUES ('blind-two', ?, ?, ?, 'Checker', 'pass',
         '2026-11-02T00:00:00.000Z')`,
      id,
      revision,
      checkerId,
    );
    expect(await card(null)).toMatchObject({ reviews: 2, passes: 1 });
    expect(await items(id, checker)).toContainEqual(blind);
    expect(await items(id, maker)).toContainEqual(blind);
    expect(await items(id, owner)).toContainEqual(blind);
    expect(
      await read(call("/api/gallery/review/community/issues", owner)),
    ).toMatchObject({ issues: [{ id: "blind-one" }], disputed: [id] });
    expect(await card(maker)).toMatchObject({ outcome: "flagged" });
  });

  it("numbers by when each was written and counts one pass a person a version, whichever region took it", async () => {
    const env = environment();
    const { id, revisionOf, postAt, items, card, change, post } =
      await drawing(env);
    const reader = await signIn(env.authDurable, "reader@example.com");
    const revision = await revisionOf(id);
    const now = Date.now();
    await postAt(now, id, reader, {
      revision,
      kind: "comment",
      note: "Here first.",
    });
    await postAt(now + 1000, id, reader, { revision, kind: "pass" });
    // The other region's comment, written earlier, and its copy of the same
    // person's pass arrive afterwards.
    env.gallerySql.exec(
      `INSERT INTO entry_reviews (id, entry_id, preview_revision, reviewer_id,
         reviewer_name, verdict, note, visibility, created_at)
       VALUES ('there-first', ?, ?, 'someone', 'Someone', 'comment',
         'There first.', 'public', ?)`,
      id,
      revision,
      new Date(now - 1000).toISOString(),
    );
    env.gallerySql.exec(
      `INSERT INTO entry_reviews (id, entry_id, preview_revision, reviewer_id,
         reviewer_name, verdict, visibility, created_at)
       SELECT 'pass-there', entry_id, preview_revision, reviewer_id,
         reviewer_name, verdict, visibility, ?
       FROM entry_reviews WHERE verdict = 'pass'`,
      new Date(now + 2000).toISOString(),
    );
    const seen = await items(id, null);
    expect(
      seen.map((item) => [item.kind, item.number, item.note || null]),
    ).toEqual([
      ["comment", 1, "There first."],
      ["comment", 2, "Here first."],
      ["pass", null, null],
    ]);
    expect(await card(null)).toMatchObject({
      reviews: 1,
      comments: 2,
      passes: 1,
    });
    const original = seen.find((item) => item.kind === "pass")!;
    expect(
      (await change(original.id, reader, { action: "withdraw", revision }))
        .status,
    ).toBe(200);
    expect(await card(null)).toMatchObject({ passes: 0, reviews: 0 });
    const after = await (
      await post(id, reader, { revision, kind: "pass" })
    ).json();
    expect(
      (await items(id, null)).filter((item) => item.kind === "pass"),
    ).toMatchObject([{ id: after.review.id }]);
    expect(await card(null)).toMatchObject({ passes: 1, reviews: 1 });
  });

  it("takes feedback on a dataset's drawing though its store takes no other write", async () => {
    const env = environment();
    const owner = await ownerAccountOf(env);
    const reader = await signIn(env.authDurable, "reader@example.com");
    await route(
      env,
      new Request(`${ORIGIN}/api/gallery/sources/analoggenie/entries`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: owner },
        body: JSON.stringify({
          entries: [
            { id: "ag-308", name: "AG 308", projectText: projectText("ag") },
          ],
        }),
      }),
    );
    const call = (path: string, init: RequestInit = {}) =>
      route(
        env,
        new Request(`${ORIGIN}${path}`, {
          ...init,
          headers: { Origin: ORIGIN, Cookie: reader },
        }),
      );
    const revision = (
      (await (await call("/api/gallery/ag-308?summary=1")).json()) as {
        entry: { previewRevision: string };
      }
    ).entry.previewRevision;
    expect(
      (
        await call("/api/gallery/ag-308/reviews", {
          method: "POST",
          body: JSON.stringify({
            revision,
            kind: "comment",
            note: "Odd bias.",
          }),
        })
      ).status,
    ).toBe(200);
    // A dataset's queue lists only drawings with a comparison.
    expect(
      await (await call("/api/gallery/review/analoggenie/queue")).json(),
    ).toEqual({ entries: [] });
  });

  it("answers a fix of a version with an open issue", async () => {
    const env = environment();
    const { maker, id, call, read, revisionOf, post } = await drawing(env);
    const reader = await signIn(env.authDurable, "reader@example.com");
    const revision = await revisionOf(id);
    await post(id, reader, { revision, kind: "issue", flags: ["wiring"] });
    await call(`/api/gallery/${id}`, maker, {
      method: "PUT",
      body: JSON.stringify({
        name: "Two-stage OTA",
        projectText: wiredProjectText("Two-stage OTA", 260),
      }),
    });
    // Anyone reads the fixes, signed out too.
    const after = await read<{
      fixes: { fromRevision: string; addressed: number }[];
    }>(call(`/api/gallery/${id}/reviews`, null));
    expect(after.fixes).toMatchObject([
      { fromRevision: revision, addressed: 1 },
    ]);
  });
});
