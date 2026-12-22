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
import ota from "../apps/editor/src/examples/five-transistor-ota-sky130.icproj.json";
import { restricted, confirmed, recordGrant, rightsOf } from "./open-circuit";
import type { EntryRow } from "./gallery-store";
import { schemaRestore } from "./gallery-store-backup";
import { parseProject, serializeProject } from "@icm/project-protocol";
it("accepts the shared OTA AC dependency reference but rejects model payloads and undeclared libraries", () => {
  const project = parseProject(JSON.stringify(ota));
  const tt = project.simulationFolders.find(
    (f) => f.name === "AC response (TT)",
  )!;
  project.simulationFolders = [tt];
  expect(restricted(project, true)).toBe(false);
  const deck = tt.input.files[0]!;
  const text = deck.text;
  for (const addition of [
    ".model private nmos",
    "* comment\u2028.model private nmos",
    "* comment\u2029.lib secret",
    ".lib secret",
    '.lib "secret.lib" tt',
  ]) {
    deck.text = text + "\n" + addition;
    expect(restricted(project, true)).toBe(true);
  }
  deck.text = text;
  tt.input.dependencies = [];
  expect(restricted(project, true)).toBe(true);
});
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
it("keeps legacy and independently dedicated scopes separate on a repair", () => {
  const row = {
    author: "Original",
    project_text: "fixed",
    name: "Legacy",
    description: "old",
    tags: "tag",
  } as EntryRow;
  const request = { projectText: "fixed" };
  const user = { id: "f", displayName: "Fixer" };
  const fix = confirmed(
    { ...request, dedication: dedicationFor(request, user.id, "entry") },
    user,
    "entry",
    true,
  );
  expect(fix?.scope).toEqual(["drawing-fix"]);
  const legacy = recordGrant(row, fix, row, true);
  expect(rightsOf(legacy)).toMatchObject({
    scope: ["drawing-fix"],
    originalAuthor: "Original",
  });
  const other = recordGrant(
    row,
    fix,
    { ...row, description: "different" },
    true,
  );
  expect(JSON.parse(legacy!).history[0].content).toEqual(
    JSON.parse(other!).history[0].content,
  );
  const published = recordGrant(row, {
    scope: ["drawing", "details", "testbenches"],
    byline: "Original",
  });
  const prior = { ...row, open_circuit: published };
  const edited = recordGrant(prior, { scope: ["details"], byline: "Editor" });
  const repaired = recordGrant(
    { ...row, open_circuit: edited },
    fix,
    row,
    true,
  );
  expect(rightsOf(repaired)).toMatchObject({
    author: "Fixer",
    details: { author: "Editor" },
    drawing: { author: "Original" },
    testbenches: { author: "Original" },
  });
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
    dedicationFor(input, user.id, "new", Date.now() - 310000),
    dedicationFor({ ...input, description: "changed" }, user.id, "new"),
    dedicationFor({ ...input, publicSimulation: true }, user.id, "new"),
  ]) {
    expect((await send({ ...input, dedication }))?.status).toBe(400);
  }
  // Another account signed in from another tab: nothing goes out as it.
  const switched = await send({
    ...input,
    dedication: dedicationFor(input, "someone", "new"),
  });
  expect(switched?.status).toBe(409);
  expect(await switched!.json()).toEqual({ error: "account-changed" });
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
  const unavailable = await route(
    env,
    new Request(ORIGIN + "/api/gallery/" + id + "/copy", {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN },
      body: JSON.stringify({ kind: "cell", revisionId: latest.revision }),
    }),
  );
  expect(unavailable.status).toBe(404);
  const partial = await route(
    env,
    new Request(ORIGIN + "/api/gallery/" + id, {
      method: "PATCH",
      headers: { Cookie: cookie, Origin: ORIGIN },
      body: JSON.stringify({
        name: "Legacy edit",
        description: "Only details",
      }),
    }),
  );
  expect(partial.status).toBe(200);
  const legacy = await read("/" + id);
  expect(legacy.rights.scope).toEqual(["details"]);
  const copy = await route(
    env,
    new Request(ORIGIN + "/api/gallery/" + id + "/copy", {
      method: "POST",
      headers: { Cookie: cookie, Origin: ORIGIN },
      body: JSON.stringify({
        kind: "branch",
        revisionId: legacy.rights.revision,
      }),
    }),
  );
  expect(copy.status).toBe(404);
  expect(legacy.entry.revisionId).toBeUndefined();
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
