import { expect, it } from "vitest";
import {
  adminOf,
  environment,
  ORIGIN,
  projectText,
  route,
  seatOf,
  submissionRequest,
  submitOne,
  wiredProjectText,
} from "./gallery.test-support";

it.each(["new", "legacy"])(
  "separates curator, inherited author and later AI owner of a %s delegated child",
  async (version) => {
    const env: ReturnType<typeof environment> = environment({
      GALLERY: {
        getByName: (name) => ({
          fetch: (input, init) =>
            env.GALLERY.getByName(name).fetch(String(input), init),
        }),
      },
    });
    const first = await seatOf(env, 0),
      second = await seatOf(env, 1),
      curator = await adminOf(env);
    const read = async (key: string) =>
      (await route(env, new Request(ORIGIN + "/api/gallery/" + key))).json();
    const parent = await submitOne(env, "Seat parent", { cookie: first });
    const original = (await read("bylines?ids=" + parent)).cards[0];
    const created = await route(
      env,
      submissionRequest(
        {
          name: "Seat child",
          projectText: projectText("Seat child"),
          parentEntryId: parent,
        },
        { cookie: curator },
      ),
    );
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };
    const credit = async () => (await read("bylines?ids=" + id)).cards[0];
    expect((await credit()).username).toBe(original.username);
    const before = await read(id);
    expect(before.entry.rights.contributions[0].author).not.toBe(
      original.author,
    );
    if (version === "legacy")
      env.gallerySql.exec(
        "UPDATE gallery_entries SET open_circuit=json_remove(open_circuit,'$.originalActor') WHERE id=?",
        id,
      );
    const transfer = await route(
      env,
      new Request(ORIGIN + "/api/gallery/" + id, {
        method: "PUT",
        headers: { origin: ORIGIN, cookie: second },
        body: JSON.stringify({
          name: "New seat",
          projectText: wiredProjectText(),
          takeOver: true,
        }),
      }),
    );
    expect(transfer.status).toBe(200);
    expect(await credit()).toMatchObject({
      author: original.author,
      username: original.username,
    });
    expect((await read("portfolio/" + original.username)).circuits).toContain(
      id,
    );
    expect((await read(id)).entry.rights.contributions[0]).toEqual(
      before.entry.rights.contributions[0],
    );
    const pin = await env.authDurable.fetch(
      new Request(ORIGIN + "/api/auth/portfolio", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: second,
          "content-type": "application/json",
        },
        body: JSON.stringify({ id, pinned: true }),
      }),
    );
    expect(pin.status).toBe(403);
    // Simulate an older transferred child whose ledger predates retained author IDs.
    env.gallerySql.exec(
      "UPDATE gallery_entries SET open_circuit=json_remove(open_circuit,'$.originalActor') WHERE id=?",
      id,
    );
    expect((await credit()).username).toBeUndefined();
    expect((await credit()).author).toBe(original.author);
  },
);
