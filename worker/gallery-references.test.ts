// Reference images of community circuits, beside them in /review.

import { describe, expect, it } from "vitest";
import { routeGalleryRequest } from "./gallery";
import {
  ORIGIN,
  environment,
  makerOf,
  ownerAccountOf,
  route,
  signIn,
  submitOne,
} from "./gallery.test-support";

describe("reference images", () => {
  it("are put by the circuit's author or the Owner, with the right to share, and read by signed-in readers", async () => {
    const env = environment();
    const owner = await ownerAccountOf(env);
    const maker = await makerOf(env);
    const reader = await signIn(env.authDurable, "reader@example.com");
    const id = await submitOne(env, "Bandgap", { cookie: maker });
    const call = (cookie: string, init: RequestInit = {}, path = id) =>
      route(
        env,
        new Request(`${ORIGIN}/api/gallery/${path}/reference`, {
          ...init,
          headers: { Origin: ORIGIN, Cookie: cookie },
        }),
      );
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2]);
    const image = { type: "image/png", data: png.toString("base64") };
    const put = (cookie: string, body: object) =>
      call(cookie, { method: "PUT", body: JSON.stringify(body) });
    // The entry says whether there is one, as the wall does, so a reader
    // asks for the picture only then (#2163).
    const entry = async (query = "") =>
      (
        (await (
          await route(env, new Request(`${ORIGIN}/api/gallery/${id}${query}`))
        ).json()) as { entry: { hasReference?: boolean } }
      ).entry;
    expect(await entry()).not.toHaveProperty("hasReference");

    expect((await put(reader, { image, rights: true })).status).toBe(403);
    expect(await (await put(maker, { image })).json()).toEqual({
      error: "rights-required",
    });
    expect(
      await (
        await put(maker, {
          image: { type: "image/jpeg", data: image.data },
          rights: true,
        })
      ).json(),
    ).toEqual({ error: "invalid-image" });
    const saved = await put(maker, { image, rights: true });
    expect(saved.status).toBe(200);
    const { revision } = (await saved.json()) as { revision: string };
    expect((await entry()).hasReference).toBe(true);
    expect((await entry("?summary=1")).hasReference).toBe(true);

    // Any signed-in reader sees it, and the review queue names it.
    const read = await call(reader);
    expect(read.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await read.arrayBuffer())).toEqual(png);
    const queue = await route(
      env,
      new Request(`${ORIGIN}/api/gallery/review/community/queue`, {
        headers: { Origin: ORIGIN, Cookie: reader },
      }),
    );
    expect(await queue.json()).toMatchObject({
      entries: [{ id, reference: { revision } }],
    });
    expect(
      (
        await routeGalleryRequest(
          new Request(`${ORIGIN}/api/gallery/${id}/reference`),
          env,
        )
      )?.status,
    ).toBe(200);
    const reference = `${ORIGIN}/api/gallery/${id}/reference?exact=1&v=`;
    expect((await route(env, new Request(reference + revision))).status).toBe(
      200,
    );
    const stale = await route(env, new Request(reference + "old-revision"));
    expect(stale.status).toBe(404);
    expect(await stale.json()).toEqual({ error: "revision-unavailable" });
    // A dataset's entries take none.
    expect((await call(owner, {}, "ag-308")).status).toBe(404);

    // The Owner may remove it too.
    expect((await call(owner, { method: "DELETE" })).status).toBe(200);
    expect((await call(reader)).status).toBe(404);
    expect(await entry()).not.toHaveProperty("hasReference");
  });

  it("go with their entry and with their author's account", async () => {
    const env = environment();
    const maker = await makerOf(env);
    const call = (path: string, method: string, body?: object) =>
      route(
        env,
        new Request(`${ORIGIN}/api/gallery/${path}`, {
          method,
          headers: { Origin: ORIGIN, Cookie: maker },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2]);
    const image = { type: "image/png", data: data.toString("base64") };
    const publish = async (name: string) => {
      const id = await submitOne(env, name, { cookie: maker });
      expect(
        (await call(`${id}/reference`, "PUT", { image, rights: true })).status,
      ).toBe(200);
      return id;
    };
    const kept = () =>
      env.gallerySql
        .exec<{ entry_id: string }>("SELECT entry_id FROM entry_references")
        .toArray()
        .map((row) => row.entry_id);

    const first = await publish("Deleted alone");
    const second = await publish("Deleted with its author");
    expect((await call(first, "DELETE")).status).toBe(200);
    expect(kept()).toEqual([second]);

    const { owner_user_id: userId } = env.gallerySql
      .exec<{
        owner_user_id: string;
      }>("SELECT owner_user_id FROM gallery_entries WHERE id = ?", second)
      .one();
    const deleted = await env.GALLERY.getByName("gallery").fetch(
      "https://gallery/delete-account",
      { method: "POST", body: JSON.stringify({ userId }) },
    );
    expect(await deleted.json()).toMatchObject({ entries: 1 });
    expect(kept()).toEqual([]);
  });

  it("of circuits deleted before theirs went along are removed once, and no other", async () => {
    const env = environment();
    const maker = await makerOf(env);
    const [kept, recycled] = [
      await submitOne(env, "Still here", { cookie: maker }),
      await submitOne(env, "In the bin", { cookie: maker }),
    ];
    env.gallerySql.exec(
      "UPDATE gallery_entries SET status = 'recycled' WHERE id = ?",
      recycled,
    );
    const put = (id: string) =>
      env.gallerySql.exec(
        "INSERT INTO entry_references VALUES (?, 'image/png', 'AAAA', 'r', 'u', '2026-10-01T00:00:00.000Z')",
        id,
      );
    [kept, recycled, "gone-1", "gone-2", "gone-3"].forEach(put);
    const pass = async (limit?: number) =>
      (
        await env.GALLERY.getByName("gallery").fetch(
          "https://gallery/orphan-references",
          {
            method: "POST",
            body: JSON.stringify({ limit, scheduled: true }),
          },
        )
      ).json();
    const left = () =>
      env.gallerySql
        .exec<{ entry_id: string }>("SELECT entry_id FROM entry_references")
        .toArray()
        .map((row) => row.entry_id)
        .sort();
    expect(await pass(2)).toEqual({ removed: 2, remaining: true });
    expect(await pass(2)).toEqual({ removed: 1, remaining: false });
    expect(left()).toEqual([kept, recycled].sort());
    // One time only: whatever is found later is somebody's to look at.
    put("later");
    expect(await pass()).toEqual({ removed: 0, remaining: false });
    expect(left()).toContain("later");
  });
});
