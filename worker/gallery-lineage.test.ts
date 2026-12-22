import { parseProject, serializeCompactProject } from "@icm/project-protocol";
import ota from "../apps/editor/src/examples/five-transistor-ota-sky130.icproj.json" with { type: "json" };
import { expect, it } from "vitest";
import {
  environment,
  adminOf,
  makerOf,
  submitOne,
  submissionRequest,
  route,
  ORIGIN,
  wiredProjectText,
  testbenchProjectText,
} from "./gallery.test-support";

it("finds public derivatives without reading every Project and preview", async () => {
  const env = environment();
  const id = await submitOne(env, "Original");
  env.galleryQueries.length = 0;
  const response = await route(env, new Request(ORIGIN + "/api/gallery/" + id));
  expect(response.status).toBe(200);
  const query = env.galleryQueries.find((q) =>
    q.includes("json_each(e.open_circuit"),
  );
  expect(query).toBeDefined();
  const plan = env.gallerySql
    .exec<{ detail: string }>("EXPLAIN QUERY PLAN " + query, id)
    .toArray();
  expect(plan.map((step) => step.detail)).toContainEqual(
    expect.stringMatching(/^(SCAN|SEARCH) e USING COVERING INDEX /),
  );
});

it("publishes a separate Branch with authenticated direct links only after publication", async () => {
  const env = environment();
  const source = parseProject(JSON.stringify(ota));
  source.simulationFolders = source.simulationFolders.filter(
    (folder) => folder.name === "AC response (TT)",
  );
  expect(source.simulationFolders).toHaveLength(1);
  const id = await submitOne(env, "Original", {
    text: serializeCompactProject(source),
    publicSimulation: false,
  });
  const cookie = await makerOf(env);
  const read = async (key: string) =>
    (await route(env, new Request(ORIGIN + "/api/gallery/" + key))).json();
  const original = await read(id);
  expect(original.entry.revisionId).toMatch(/^[a-f0-9-]{36}$/);
  const copy = await route(
    env,
    new Request(ORIGIN + "/api/gallery/" + id + "/copy", {
      method: "POST",
      headers: {
        Cookie: cookie,
        Origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        kind: "branch",
        revisionId: original.entry.revisionId,
      }),
    }),
  );
  expect(copy.status).toBe(200);
  const { receipt, projectText } = (await copy.json()) as {
    receipt: string;
    projectText: string;
  };
  const branch = parseProject(projectText);
  expect(branch.simulationFolders).toHaveLength(0);
  const load = branch.documents[0]!.instances.find(
    (instance) => instance.reference === "CL",
  )!;
  expect(load.netlist!.parameters.value).toBe("1p");
  load.netlist!.parameters.value = "2p";
  expect((await read(id)).entry.derivatives).toEqual([]);
  const publish = async (user: string) =>
    route(
      env,
      submissionRequest(
        {
          name: "Derivative",
          description: "edited",
          projectText: serializeCompactProject(branch),
          sourceReceipts: [receipt],
        },
        { cookie: user },
      ),
    );
  expect((await publish(await adminOf(env))).status).toBe(403);
  const response = await publish(cookie);
  expect(response.status).toBe(201);
  const derivative = await read(((await response.json()) as { id: string }).id);
  const capacitance = (text: string) =>
    parseProject(text).documents[0]!.instances.find(
      (instance) => instance.reference === "CL",
    )!.netlist!.parameters.value;
  expect(capacitance(derivative.projectText)).toBe("2p");
  expect(capacitance((await read(id)).projectText)).toBe("1p");
  expect(derivative.ownerUserId).not.toBe(original.ownerUserId);
  expect(derivative.entry.sources).toEqual([
    {
      kind: "branch",
      entryId: id,
      revisionId: original.entry.revisionId,
      contributor: original.rights.author,
    },
  ]);
  expect((await read(id)).entry.derivatives).toEqual([
    {
      entryId: derivative.entry.id,
      kind: "branch",
      revisionId: original.entry.revisionId,
    },
  ]);
});

it("keeps inserted Cell revisions through source edits and hides withdrawn credit", async () => {
  const env = environment(),
    cookie = await adminOf(env);
  const headers = {
    Cookie: cookie,
    Origin: ORIGIN,
    "content-type": "application/json",
  };
  const url = (id: string) => ORIGIN + "/api/gallery/" + id;
  const read = async (id: string) =>
    (await route(env, new Request(url(id)))).json();
  const edit = async (id: string, name: string, sourceReceipts?: string[]) =>
    route(
      env,
      new Request(url(id), {
        method: "PUT",
        headers,
        body: JSON.stringify({
          name,
          projectText: wiredProjectText(name),
          sourceReceipts,
        }),
      }),
    );
  const target = await submitOne(env, "Assembly", { cookie });
  const ids = await Promise.all(
    ["OTA", "Load"].map((name) => submitOne(env, name, { cookie })),
  );
  const sources = await Promise.all(
    ids.map(async (id) => (await read(id)).entry),
  );
  const copy = async (id: string, revisionId: string) =>
    route(
      env,
      new Request(url(id) + "/copy", {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "cell", revisionId }),
      }),
    );
  const receipts = await Promise.all(
    sources.map(
      async (s) => (await (await copy(s.id, s.revisionId)).json()).receipt,
    ),
  );
  expect((await edit(target, "Assembly edited", receipts)).status).toBe(200);
  expect((await read(target)).entry.sources).toHaveLength(2);
  const first = sources[0];
  for (const name of ["Edit one", "Edit two"])
    expect((await edit(first.id, name)).status).toBe(200);
  expect((await read(target)).entry.sources[0].revisionId).toBe(
    first.revisionId,
  );
  expect((await copy(first.id, first.revisionId)).status).toBe(404);
  const version = (
    await (
      await route(env, new Request(url(first.id) + "/versions", { headers }))
    ).json()
  ).versions.at(-1);
  const history = await route(
    env,
    new Request(url(first.id) + "/copy", {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "branch",
        revisionId: version.rights.revision,
        versionId: version.versionId,
      }),
    }),
  );
  expect(history.status).toBe(200);
  expect(
    (
      await route(
        env,
        new Request(url(first.id) + "/recycle", { method: "POST", headers }),
      )
    ).ok,
  ).toBe(true);
  expect((await read(target)).entry.sources[0]).toEqual({
    kind: "cell",
    unavailable: true,
  });
  expect((await copy(first.id, first.revisionId)).status).toBe(404);
});

it("keeps private tests and imported claims outside public lineage", async () => {
  const env = environment();
  const cookie = await makerOf(env);
  const id = await submitOne(env, "Private input", {
    cookie,
    text: testbenchProjectText("Source", "private-secret"),
    publicSimulation: false,
  });
  const read = async (key: string) =>
    (await route(env, new Request(ORIGIN + "/api/gallery/" + key))).json();
  const { entry } = await read(id);
  const request = new Request(ORIGIN + "/api/gallery/" + id + "/copy", {
    method: "POST",
    headers: { Cookie: cookie, Origin: ORIGIN },
    body: JSON.stringify({ revisionId: entry.revisionId, kind: "branch" }),
  });
  const copy = await (await route(env, request)).json();
  expect(copy.projectText).not.toContain("private-secret");
  const claim = {
    name: "Identical",
    projectText: copy.projectText,
    ownerUserId: "forged",
    sources: [{ entryId: id, revisionId: entry.revisionId, kind: "branch" }],
  };
  const other = await adminOf(env);
  const publish = (body: unknown) =>
    route(env, submissionRequest(body, { cookie: other }));
  expect(
    (await publish({ ...claim, sourceReceipts: [entry.revisionId] })).status,
  ).toBe(403);
  const response = await publish(claim);
  expect(response.status).toBe(201);
  const independent = await read((await response.json()).id);
  expect(independent.entry.sources).toEqual([]);
  expect(independent.ownerUserId).not.toBe("forged");
  expect((await read(id)).entry.derivatives).toEqual([]);
});

it("never discloses a retained Testbench to a public copier", async () => {
  const env = environment(),
    cookie = await adminOf(env);
  const id = await submitOne(env, "History", {
    text: testbenchProjectText("Original", "past-secret"),
    cookie,
    publicSimulation: true,
  });
  const url = ORIGIN + "/api/gallery/" + id;
  const update = await route(
    env,
    new Request(url, {
      method: "PUT",
      headers: { Cookie: cookie, Origin: ORIGIN },
      body: JSON.stringify({
        name: "Edited",
        projectText: testbenchProjectText(),
        publicSimulation: true,
      }),
    }),
  );
  expect(update.status).toBe(200);
  const version = (
    await (await route(env, new Request(url + "/versions"))).json()
  ).versions[0];
  const copy = await route(
    env,
    new Request(url + "/copy", {
      method: "POST",
      headers: { Cookie: await makerOf(env), Origin: ORIGIN },
      body: JSON.stringify({
        kind: "branch",
        versionId: version.versionId,
        revisionId: version.rights.revision,
      }),
    }),
  );
  expect(copy.status).toBe(200);
  expect((await copy.json()).projectText).not.toContain("past-secret");
});
