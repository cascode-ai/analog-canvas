import { createEmptyProject } from "@icm/model";
import { readFileSync } from "node:fs";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { describe, expect, it } from "vitest";

import {
  deleteCloudProject,
  listCloudProjects,
  openCloudProject,
  saveCloudProject,
  editShelfProject,
  setShelfFavorite,
} from "./cloud-projects";

const project = createEmptyProject("portable-project", "Cloud Circuit");
const summary = {
  id: "cloud-1",
  name: "Cloud Circuit",
  updatedAt: "2026-08-28T10:00:00.000Z",
  revision: 1,
  schemaVersion: project.schemaVersion,
  galleryEntryId: null,
  favorite: false,
};

function respondWith(status: number, body: unknown) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchLike = ((url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
    );
  }) as unknown as typeof fetch;
  return { fetchLike, calls };
}

it.each([
  [
    429,
    { error: "too-many-requests", retryAfterSeconds: 12 },
    "Wait 12 seconds",
  ],
  [503, {}, "server could not answer"],
] as const)(
  "preserves HTTP %s when opening a Cloud Project",
  async (status, body, message) => {
    expect(
      await openCloudProject("p1", respondWith(status, body).fetchLike),
    ).toMatchObject({
      status: "unreachable",
      message: expect.stringContaining(message),
    });
  },
);

it("keeps signed-out, missing and offline Cloud Projects distinct", async () => {
  expect(await openCloudProject("p1", respondWith(401, {}).fetchLike)).toEqual({
    status: "signed-out",
  });
  expect(await openCloudProject("p1", respondWith(404, {}).fetchLike)).toEqual({
    status: "not-found",
  });
  expect(
    await openCloudProject("p1", async () => {
      throw new TypeError("offline");
    }),
  ).toMatchObject({
    status: "unreachable",
    message: expect.stringContaining("Check your connection"),
  });
});

describe("Cloud Project client", () => {
  it("keeps an accepted creation and saves newer edits after recovering its binding", async () => {
    const requests: Request[] = [];
    const fetchLike: typeof fetch = async (url, init) => {
      const request = new Request(
        new URL(String(url), "https://canvas.test"),
        init,
      );
      requests.push(request);
      if (requests.length === 1)
        return Response.json(
          { error: "project-create-pending" },
          { status: 503 },
        );
      return Response.json({
        project: {
          ...summary,
          saveToken: "head-created",
          revision: requests.length - 1,
        },
      });
    };
    expect(await saveCloudProject(project, null, fetchLike)).toMatchObject({
      status: "pending",
      message: expect.stringContaining("My shelf"),
    });
    const edited = { ...project, name: "Updated while waiting" };
    expect(await saveCloudProject(edited, null, fetchLike)).toMatchObject({
      status: "saved",
      project: { revision: 2 },
    });
    const [first, retry, update] = requests;
    expect(first!.headers.get("idempotency-key")).toBeTruthy();
    expect(retry!.headers.get("idempotency-key")).toBe(
      first!.headers.get("idempotency-key"),
    );
    expect(await retry!.text()).toBe(await first!.text());
    expect(update!.method).toBe("PUT");
    expect(update!.headers.get("if-match")).toBe("head-created");
    expect(await update!.json()).toMatchObject({ name: edited.name });
  });

  it("creates an unbound Project and updates a bound revision", async () => {
    const created = respondWith(201, { project: summary });
    expect(await saveCloudProject(project, null, created.fetchLike)).toEqual({
      status: "saved",
      project: summary,
    });
    expect(created.calls[0]).toMatchObject({
      url: "/api/projects",
      init: { method: "POST", credentials: "same-origin" },
    });

    const updatedSummary = { ...summary, revision: 2 };
    const updated = respondWith(200, { project: updatedSummary });
    expect(
      await saveCloudProject(
        project,
        { id: summary.id, revision: 1 },
        updated.fetchLike,
      ),
    ).toEqual({ status: "saved", project: updatedSummary });
    expect(updated.calls[0]!.url).toBe("/api/projects/cloud-1");
    expect(updated.calls[0]!.init?.method).toBe("PUT");
    expect(new Headers(updated.calls[0]!.init?.headers).get("if-match")).toBe(
      "revision-1",
    );
  });

  it("reports conflict, capacity, sign-in, size, and network failures", async () => {
    expect(
      await saveCloudProject(
        project,
        { id: summary.id, revision: 1 },
        respondWith(409, {
          error: "revision-conflict",
          project: { ...summary, revision: 2 },
        }).fetchLike,
      ),
    ).toMatchObject({ status: "conflict", project: { revision: 2 } });
    expect(
      await saveCloudProject(
        project,
        null,
        respondWith(409, {
          error: "project-limit",
          projects: [summary],
        }).fetchLike,
      ),
    ).toEqual({ status: "limit", projects: [summary] });
    for (const [status, expected] of [
      [401, "signed-out"],
      [413, "too-large"],
      [500, "rejected"],
    ] as const) {
      expect(
        (
          await saveCloudProject(
            project,
            null,
            respondWith(status, {}).fetchLike,
          )
        ).status,
      ).toBe(expected);
    }
    expect(
      await saveCloudProject(project, null, respondWith(507, {}).fetchLike),
    ).toMatchObject({
      status: "rejected",
      message: expect.stringContaining("Your changes stay in this browser"),
    });
    const offline = (() =>
      Promise.reject(new Error("offline"))) as unknown as typeof fetch;
    expect(await saveCloudProject(project, null, offline)).toEqual({
      status: "unreachable",
      message: "offline",
    });
  });

  it.each([
    [undefined, "Cloud revision conflict"],
    [
      "heads-regional-version",
      "This Project changed in another region. Keep your local draft and review the versions in My shelf.",
    ],
  ])(
    "only gives regional conflict advice for a regional save token (%s)",
    async (saveToken, message) => {
      expect(
        await saveCloudProject(
          project,
          { id: summary.id, revision: 1, ...(saveToken ? { saveToken } : {}) },
          respondWith(409, { error: "revision-conflict" }).fetchLike,
        ),
      ).toEqual({ status: "rejected", message });
    },
  );

  it("distinguishes a missing bound Project from an unavailable create endpoint", async () => {
    expect(
      await saveCloudProject(
        project,
        { id: summary.id, revision: 1 },
        respondWith(404, {}).fetchLike,
      ),
    ).toEqual({ status: "not-found" });
    expect(
      await saveCloudProject(project, null, respondWith(404, {}).fetchLike),
    ).toEqual({
      status: "unreachable",
      message: "Cloud Project service is unavailable (404)",
    });
  });

  it("lists summaries and opens one private Project", async () => {
    expect(
      await listCloudProjects(
        respondWith(200, { projects: [summary] }).fetchLike,
      ),
    ).toEqual({ status: "listed", projects: [summary] });
    expect(await listCloudProjects(respondWith(401, {}).fetchLike)).toEqual({
      status: "signed-out",
    });
    expect(await listCloudProjects(respondWith(503, {}).fetchLike)).toEqual({
      status: "unreachable",
      message: "Cloud Project list is unavailable (503)",
    });
    const opened = respondWith(200, {
      project: { ...summary, projectText: "{}" },
    });
    expect(await openCloudProject("cloud 1", opened.fetchLike)).toEqual({
      status: "opened",
      project: { ...summary, projectText: "{}" },
    });
    expect(opened.calls[0]!.url).toBe("/api/projects/cloud%201");
    // Its caller forgets a "not-found" Project, so only a 404 is one.
    expect(
      await openCloudProject("cloud 1", respondWith(404, {}).fetchLike),
    ).toEqual({ status: "not-found" });
    for (const [status, body] of [
      [429, { error: "too-many-requests", retryAfterSeconds: 60 }],
      [503, {}],
      [200, { project: null }],
    ] as const)
      expect(
        (await openCloudProject("cloud 1", respondWith(status, body).fetchLike))
          .status,
      ).toBe("unreachable");

    const deleted = respondWith(200, { projects: [] });
    expect(await deleteCloudProject("cloud 1", deleted.fetchLike)).toEqual({
      status: "deleted",
      projects: [],
    });
    expect(deleted.calls[0]).toMatchObject({
      url: "/api/projects/cloud%201",
      init: { method: "DELETE", credentials: "same-origin" },
    });
    // A delete that happened with an unreadable reply leaves the list unknown,
    // never empty: an empty list would hide the account's other Projects.
    const truncated = (() =>
      Promise.resolve(
        new Response('{"projects": [', { status: 200 }),
      )) as unknown as typeof fetch;
    expect(await deleteCloudProject("cloud 1", truncated)).toEqual({
      status: "deleted",
      projects: null,
    });
  });
});

describe("Shelf card operations", () => {
  it("duplicates all Project data with an independent identity and no Gallery binding", async () => {
    const source = parseProject(
      serializeProject(
        parseProject(
          readFileSync(
            new URL(
              "../../examples/five-transistor-ota-sky130.icproj.json",
              import.meta.url,
            ),
            "utf8",
          ),
        ),
      ),
    );
    let sent: any;
    const result = await editShelfProject(
      "cloud-1",
      { kind: "duplicate" },
      async (_url, init) => {
        if (init?.method !== "POST")
          return new Response(
            JSON.stringify({
              project: {
                ...summary,
                galleryEntryId: "published",
                favorite: true,
                projectText: serializeProject(source),
              },
            }),
          );
        sent = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({ project: { ...summary, id: "copy" } }),
          { status: 201 },
        );
      },
    );
    expect(result.status).toBe("saved");
    const copied = parseProject(sent.projectText);
    expect(copied.id).not.toBe(source.id);
    expect({ ...copied, id: source.id, name: source.name }).toEqual(source);
    expect(sent).not.toHaveProperty("galleryEntryId");
    expect(sent).not.toHaveProperty("favorite");
  });
  it("renames the latest revision and surfaces conflicts without retrying over new edits", async () => {
    const calls: RequestInit[] = [];
    const result = await editShelfProject(
      "cloud-1",
      { kind: "rename", name: "New name" },
      async (_url, init) => {
        calls.push(init!);
        if (init?.method !== "PUT")
          return new Response(
            JSON.stringify({
              project: {
                ...summary,
                revision: 7,
                projectText: serializeProject(project),
              },
            }),
          );
        expect(new Headers(init.headers).get("if-match")).toBe("revision-7");
        const sent = JSON.parse(String(init.body));
        const changed = parseProject(sent.projectText);
        expect({ ...changed, name: project.name }).toEqual(project);
        expect(changed.name).toBe("New name");
        return new Response(
          JSON.stringify({
            error: "revision-conflict",
            project: { ...summary, revision: 8 },
          }),
          { status: 409 },
        );
      },
    );
    expect(result.status).toBe("conflict");
    expect(calls).toHaveLength(2);
  });
  it("changes only the favorite metadata and reports permission failures", async () => {
    const saved = respondWith(200, { project: { ...summary, favorite: true } });
    expect(
      (await setShelfFavorite("cloud-1", true, saved.fetchLike)).favorite,
    ).toBe(true);
    expect(JSON.parse(String(saved.calls[0]!.init?.body))).toEqual({
      favorite: true,
    });
    await expect(
      setShelfFavorite("cloud-1", true, respondWith(403, {}).fetchLike),
    ).rejects.toThrow("403");
  });
});

it("shares concurrent Cloud lists but refreshes after settled reads and mutations", async () => {
  const pending: ((response: Response) => void)[] = [];
  const fetchLike = ((_url: string, init?: RequestInit) =>
    init?.method
      ? Promise.resolve(Response.json({ project: summary }, { status: 201 }))
      : new Promise<Response>((resolve) =>
          pending.push(resolve),
        )) as typeof fetch;
  const first = listCloudProjects(fetchLike);
  const concurrent = listCloudProjects(fetchLike);
  expect(pending).toHaveLength(1);
  await saveCloudProject(project, null, fetchLike);
  const afterSave = listCloudProjects(fetchLike);
  expect(pending).toHaveLength(2);
  pending[0]!(Response.json({ projects: [summary] }));
  pending[1]!(Response.json({ projects: [{ ...summary, revision: 2 }] }));
  expect(await concurrent).toEqual(await first);
  expect(await afterSave).toMatchObject({ projects: [{ revision: 2 }] });
  const refreshed = listCloudProjects(fetchLike);
  expect(pending).toHaveLength(3);
  pending[2]!(Response.json({ projects: [] }));
  expect(await refreshed).toEqual({ status: "listed", projects: [] });
});
