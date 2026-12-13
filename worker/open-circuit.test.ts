import { expect, it } from "vitest";
import {
  adminOf,
  environment,
  ORIGIN,
  route,
  testbenchProjectText,
  submissionRequest,
} from "./gallery.test-support";
import { sessionUserOf } from "./auth";
import { routeGalleryRequest } from "./gallery";
import { dedicationFor } from "../apps/editor/src/open-circuit";
import { recordGrant, rightsOf } from "./open-circuit";
import type { EntryRow } from "./gallery-store";
import { schemaRestore } from "./gallery-store-backup";
import { parseProject, serializeProject } from "@icm/project-protocol";
it("retains the public Testbench receipt only when preserving the original files", () => {
  const row = { author: "Author", public_simulation: 1 } as EntryRow;
  const previous = recordGrant(row, {
    scope: ["drawing", "details", "testbenches"],
    byline: "Author",
  });
  const prior = { ...row, open_circuit: previous };
  const fix = { scope: ["drawing", "details"], byline: "Fixer" };
  expect(rightsOf(recordGrant(prior, fix, prior, true))).toMatchObject({
    author: "Fixer",
    testbenches: { author: "Author" },
  });
  expect(rightsOf(recordGrant(prior, fix))).not.toHaveProperty("testbenches");
});
it("binds affirmative publication to account, revision, material and a fresh action", async () => {
  const env = environment();
  const cookie = await adminOf(env);
  const input = {
    name: "Demo",
    description: "d",
    projectText: testbenchProjectText("Demo", "private_spec"),
  };
  const send = (body: unknown) =>
    routeGalleryRequest(submissionRequest(body, { cookie }), env);
  const user = (await sessionUserOf(
    submissionRequest(input, { cookie }),
    env,
  ))!;
  const proof = dedicationFor(input, user.id, "new");
  for (const dedication of [
    undefined,
    { ...proof, action: "Save" },
    dedicationFor(input, "someone", "new"),
    dedicationFor(input, user.id, "new", Date.now() - 310000),
    dedicationFor({ ...input, description: "changed" }, user.id, "new"),
    dedicationFor({ ...input, publicSimulation: true }, user.id, "new"),
  ]) {
    expect((await send({ ...input, dedication }))?.status).toBe(400);
  }
  const restricted = parseProject(input.projectText);
  restricted.simulationFolders[0]!.input.files.push({
    path: "foundry.lib",
    text: "private",
  });
  const other = {
    ...input,
    publicSimulation: true,
    projectText: serializeProject(restricted),
  };
  expect(
    (await send({ ...other, dedication: dedicationFor(other, user.id, "new") }))
      ?.status,
  ).toBe(400);
  const body = { ...input, dedication: proof };
  const created = await send(body);
  expect(created?.status).toBe(201);
  const { id } = await created!.json();
  expect((await send(body))?.status).toBe(409);
  const read = async (path: string) =>
    (await route(env, new Request(ORIGIN + "/api/gallery" + path))).json();
  const details = await read("/" + id + "?download=1");
  const list = await read("?source=community");
  expect(details.rights).toMatchObject({
    license: "CC0-1.0",
    scope: ["drawing", "details"],
    citation: "Citation is appreciated, but not required under CC0.",
  });
  expect(list.entries[0].rights).toEqual(details.rights);
  expect(JSON.stringify(details)).not.toContain("private_spec");
  expect(JSON.stringify(details.rights)).not.toMatch(/@|publisher/);
  for (const method of ["PUT", "PATCH"]) {
    const response = await routeGalleryRequest(
      new Request(ORIGIN + "/api/gallery/" + id, {
        method,
        headers: { cookie, origin: ORIGIN },
        body: JSON.stringify(body),
      }),
      env,
    );
    expect(response?.status).toBe(400);
  }
  const update = { name: "Revised", description: "d" };
  const response = await routeGalleryRequest(
    new Request(ORIGIN + "/api/gallery/" + id, {
      method: "PATCH",
      headers: { cookie, origin: ORIGIN },
      body: JSON.stringify({
        ...update,
        dedication: dedicationFor(update, user.id, id),
      }),
    }),
    env,
  );
  expect(response?.status).toBe(200);
  const latest = (await read("/" + id + "?download=1")).rights;
  expect(latest.revision).not.toBe(details.rights.revision);
  expect(latest.content).not.toBe(details.rights.content);
  expect(latest.drawing.revision).toEqual(details.rights.revision);
  const galleryEntryVersions = env.gallerySql
    .exec("SELECT * FROM gallery_entry_versions")
    .toArray();
  const galleryEntries = env.gallerySql
    .exec("SELECT * FROM gallery_entries")
    .toArray();
  env.gallerySql.exec("UPDATE gallery_entries SET open_circuit=NULL");
  expect((await read("/" + id)).rights).toEqual({
    mode: "legacy",
    license: null,
  });
  const restored = schemaRestore(env.galleryStoreStates.get("gallery")!, {
    format: "analog-canvas-gallery-schema-backup-v1",
    tables: { galleryEntries, galleryEntryVersions, cloudProjects: [] },
  });
  expect(restored.ok).toBe(true);
  expect((await read("/" + id)).rights).toEqual(latest);
  expect((await read("/" + id + "/versions")).versions[0].rights).toEqual(
    details.rights,
  );
});
