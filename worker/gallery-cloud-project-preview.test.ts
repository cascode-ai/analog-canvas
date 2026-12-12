import { expect, it, vi } from "vitest";
import * as galleryRequests from "./gallery-requests";
import {
  environment,
  makerOf,
  route,
  saveRequest,
  ORIGIN,
  projectText,
  cookieHeaders,
} from "./gallery.test-support";

// Keep the call counter in its own Vitest module registry. Even outstanding
// requests from another test file cannot reach this instance of the renderer.
vi.mock("./gallery-requests", { spy: true });

it("acknowledges unchanged saves without rendering another thumbnail or returning the drawing", async () => {
  const env = environment();
  const cookie = await makerOf(env);
  const preview = vi.mocked(galleryRequests.renderPreview);
  const created = await route(env, saveRequest(cookie, "Fast acknowledgement"));
  expect(created.status).toBe(201);
  const { project } = await created.json();
  expect(preview).toHaveBeenCalledTimes(1);
  const saved = await route(
    env,
    new Request(`${ORIGIN}/api/projects/${project.id}`, {
      method: "PUT",
      headers: {
        Origin: ORIGIN,
        Cookie: cookie,
        "If-Match": "revision-1",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Fast acknowledgement",
        projectText: projectText("Fast acknowledgement"),
      }),
    }),
  );
  expect(saved.status).toBe(200);
  expect(preview).toHaveBeenCalledTimes(1);
  const acknowledgement = (await saved.json()).project;
  expect(acknowledgement).toMatchObject({
    id: project.id,
    revision: 1,
    name: "Fast acknowledgement",
  });
  expect(acknowledgement).not.toHaveProperty("projectText");
  expect(project).not.toHaveProperty("projectText");
  const opened = await route(
    env,
    new Request(`${ORIGIN}/api/projects/${project.id}`, {
      headers: cookieHeaders(cookie),
    }),
  );
  expect((await opened.json()).project.projectText).toContain(
    "Fast acknowledgement",
  );
});
