import { expect, it } from "vitest";
import {
  environment,
  adminOf,
  submitOne,
  route,
  ORIGIN,
  wiredProjectText,
  testbenchProjectText,
} from "./gallery.test-support";

it("resolves the inspected card through two edits without substituting the latest drawing", async () => {
  const env = environment(),
    cookie = await adminOf(env);
  const headers = {
    Cookie: cookie,
    Origin: ORIGIN,
    "content-type": "application/json",
  };
  const title = "张 & OTA_1 {v2";
  const id = await submitOne(env, title, { cookie });
  const url = ORIGIN + "/api/gallery/";
  const read = async (path: string) =>
    (await route(env, new Request(url + path))).json();
  const first = await read(id);
  const revisionId = first.entry.revisionId;
  expect(
    (await read("")).entries.find((e: { id: string }) => e.id === id)
      .revisionId,
  ).toBe(revisionId);
  const cite = async (rev = revisionId) => {
    const response = await route(
      env,
      new Request(url + id + "/revisions/" + rev),
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json();
  };
  const original = await cite();
  expect(original).toMatchObject({
    entryId: id,
    revisionId,
    status: "current",
    projectText: first.projectText,
  });
  expect(original.citation.url).toBe(ORIGIN + "/g/" + id + "/r/" + revisionId);
  expect(original.citation.text).toContain(title);
  expect(original.citation.text).toContain(first.rights.author);
  expect(original.citation.bibtex).toContain(
    "张 \\& OTA\\_1 \\textbraceleft{}v2",
  );
  expect(original.citation.bibtex).toContain(original.citation.url);
  const change = async (name: string) =>
    expect(
      (
        await route(
          env,
          new Request(url + id, {
            method: "PUT",
            headers,
            body: JSON.stringify({ name, projectText: wiredProjectText(name) }),
          }),
        )
      ).status,
    ).toBe(200);
  await change("Edit one");
  expect(await cite()).toMatchObject({
    status: "previous",
    projectText: first.projectText,
    citation: original.citation,
  });
  await change("Edit two");
  expect((await read(id)).entry.name).toBe("Edit two");
  expect(await cite()).toEqual({ entryId: id, revisionId, status: "pruned" });
  const unknown = crypto.randomUUID();
  expect(await cite(unknown)).toEqual({
    entryId: id,
    revisionId: unknown,
    status: "unconfirmed",
  });
  expect(
    (
      await route(
        env,
        new Request(url + id + "/recycle", { method: "POST", headers }),
      )
    ).ok,
  ).toBe(true);
  expect(await cite()).toEqual({
    entryId: id,
    revisionId,
    status: "restricted",
  });
  expect((await cite(unknown)).status).toBe("restricted");
});

it("withdraws shared tests from a retained details revision and remembers only its identity after pruning", async () => {
  const env = environment(),
    cookie = await adminOf(env);
  const headers = {
    Cookie: cookie,
    Origin: ORIGIN,
    "content-type": "application/json",
  };
  const text = testbenchProjectText("Original", "past-secret");
  const id = await submitOne(env, "Test", {
    cookie,
    text,
    publicSimulation: true,
  });
  const url = ORIGIN + "/api/gallery/" + id;
  const write = async (method: string, body: object) =>
    expect(
      (
        await route(
          env,
          new Request(url, { method, headers, body: JSON.stringify(body) }),
        )
      ).status,
    ).toBe(200);
  await write("PATCH", { name: "New title", description: "d" });
  const revisionId = (await (await route(env, new Request(url))).json()).entry
    .revisionId;
  const cite = async () =>
    (await route(env, new Request(url + "/revisions/" + revisionId))).json();
  expect((await cite()).projectText).toContain("past-secret");
  await write("PUT", {
    name: "Withheld",
    projectText: text,
    publicSimulation: false,
  });
  const past = await cite();
  expect(past.status).toBe("previous");
  expect(JSON.stringify(past)).not.toContain("past-secret");
  await write("PATCH", { name: "Next", description: "d" });
  expect(await cite()).toEqual({ entryId: id, revisionId, status: "pruned" });
});
