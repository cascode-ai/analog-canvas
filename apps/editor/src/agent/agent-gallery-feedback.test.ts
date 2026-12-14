import { callTool } from "../../../mcp-server/src/tools";
import { GALLERY_FEEDBACK_FLAGS } from "@icm/agent-adapter";
import { serializeProject } from "@icm/project-protocol";
import { describe, expect, it } from "vitest";

import { flagsFor } from "../review-queue";
import { createAgentGalleryFeedback } from "./agent-gallery-feedback";
import {
  emptyAgentProject,
  liveAgentEditor,
} from "./live-agent-editor.test-support";

const said = (over: Record<string, unknown>) => ({
  id: "f-1",
  entryId: "e1",
  revision: "v2",
  current: true,
  kind: "comment",
  number: 1,
  public: true,
  reviewer: "Kai",
  mine: false,
  flags: [],
  note: "",
  anchor: null,
  at: "2026-12-11T00:00:00Z",
  resolved: false,
  ...over,
});

/** One entry's Gallery: its drawing, its feedback, and what it was sent. */
function gallery(
  refuse?: { status: number; error: string },
  {
    signedIn = true,
    loseFirstReply = false,
  }: { signedIn?: boolean; loseFirstReply?: boolean } = {},
) {
  const project = emptyAgentProject("Folded cascode");
  project.documents[0]!.instances.push({
    id: "inst-7",
    reference: "MB",
    symbolId: "resistor",
    placement: { position: { x: 100, y: 100 }, rotation: 0, mirror: "none" },
  });
  const items = [
    said({ id: "p-1", kind: "pass", number: null }),
    said({ note: "Which bias current?" }),
    said({
      id: "f-2",
      number: 2,
      kind: "issue",
      flags: ["netlist"],
      note: "MB's gate floats.",
      anchor: {
        kind: "device",
        side: "redraw",
        instanceId: "inst-7",
        name: "MB",
      },
      replies: [
        {
          id: "reply-a",
          entryId: "e1",
          reviewId: "f-2",
          targetId: "f-2",
          reviewer: "tz",
          mine: false,
          note: "Which version?",
          at: "2026-12-12T00:00:00Z",
        },
      ],
    }),
    said({ id: "f-3", number: 3, deleted: true, reviewer: "Deleted" }),
    said({ id: "f-0", number: 4, revision: "v1", current: false, note: "Old" }),
  ];
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const intents: string[] = [];
  const keys: (string | null)[] = [];
  const reviewers: (string | null)[] = [];
  let lost = loseFirstReply ? 1 : 0;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/auth/me")
      return Response.json({ user: signedIn ? { id: "u-agent" } : null });
    if (url.endsWith("/intent")) {
      intents.push(url);
      return Response.json({ key: `key-${intents.length}` });
    }
    if (url === "/api/gallery/e1/reviews")
      return Response.json({ revision: "v2", items, fixes: [] });
    if (url === "/api/gallery/e1")
      return Response.json({
        entry: { id: "e1" },
        projectText: serializeProject(project),
      });
    if (url.endsWith("/commit")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const headers = new Headers(init?.headers);
      sent.push({ url, body });
      keys.push(headers.get("idempotency-key"));
      reviewers.push(headers.get("x-canvas-reviewer"));
      if (refuse)
        return Response.json(
          { error: refuse.error },
          { status: refuse.status },
        );
      // The reply lands, but its receipt is lost on the way back.
      if (url.includes("/replies/") && lost-- > 0)
        throw new TypeError("Failed to fetch");
      return url.includes("/replies/")
        ? Response.json({
            reply: {
              id: "reply-b",
              entryId: "e1",
              reviewId: "f-2",
              reviewer: "You",
              mine: true,
              at: "2026-12-14T00:00:00Z",
              ...body,
            },
          })
        : Response.json({
            review: said({ ...body, id: "f-5", number: 5, mine: true }),
          });
    }
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, sent, intents, keys, reviewers };
}

async function agent(server: ReturnType<typeof gallery>) {
  const { client } = liveAgentEditor({
    project: emptyAgentProject("Working copy"),
    projectHost: { galleryFeedback: createAgentGalleryFeedback(server.fetch) },
  });
  await client.connect("session-1.code");
  return async (args: object) =>
    JSON.parse(
      (await callTool("gallery_circuits", args, { client })).content[0]!.text!,
    );
}

describe("an Agent reads and adds to a Gallery entry's feedback", () => {
  it("offers the issue reasons Review offers on a community drawing", () => {
    expect([...GALLERY_FEEDBACK_FLAGS].sort()).toEqual(
      flagsFor("community")
        .map((flag) => flag.key)
        .sort(),
    );
  });

  it("reads what its card lists: open issues first, earlier versions last, passes and bare deletions left out", async () => {
    const tool = await agent(gallery());
    const read = await tool({ action: "feedback", galleryEntryId: "e1" });
    expect(read).toMatchObject({
      ok: true,
      previewRevision: "v2",
      url: "/review?scope=community&id=e1",
    });
    expect(read.items).toEqual([
      expect.objectContaining({
        id: "f-2",
        kind: "issue",
        flags: ["netlist"],
        device: "MB",
        replies: [
          expect.objectContaining({ id: "reply-a", note: "Which version?" }),
        ],
      }),
      expect.objectContaining({ id: "f-1", note: "Which bias current?" }),
      expect.objectContaining({ id: "f-0", current: false }),
    ]);
  });

  it("posts an issue at a device by name and answers a reply, through Review's commits", async () => {
    const server = gallery();
    const tool = await agent(server);
    expect(
      await tool({
        action: "post-feedback",
        galleryEntryId: "e1",
        kind: "issue",
        flags: ["netlist"],
        device: "mb",
        note: "  R2 should be 10k.  ",
        previewRevision: "v2",
      }),
    ).toMatchObject({
      ok: true,
      feedbackId: "f-5",
      number: 5,
      url: "/review?scope=community&id=e1&message=f-5",
    });
    expect(
      await tool({
        action: "post-feedback",
        galleryEntryId: "e1",
        replyTo: "reply-a",
        note: "The current one.",
      }),
    ).toMatchObject({ ok: true, feedbackId: "reply-b", number: 2 });
    expect(server.sent).toEqual([
      {
        url: "/api/gallery/e1/reviews/commit",
        body: {
          kind: "issue",
          revision: "v2",
          note: "R2 should be 10k.",
          anchor: {
            kind: "device",
            side: "redraw",
            instanceId: "inst-7",
            name: "MB",
          },
          flags: ["netlist"],
        },
      },
      {
        url: "/api/gallery/e1/reviews/f-2/replies/commit",
        body: {
          targetId: "reply-a",
          note: "The current one.",
          expectedReviewerId: "u-agent",
        },
      },
    ]);
    // Review's requests, as the Editor's account.
    expect(server.reviewers).toEqual(["u-agent", null]);
  });

  it("repeats an unconfirmed reply with its first intent, so it posts once", async () => {
    const server = gallery(undefined, { loseFirstReply: true });
    const tool = await agent(server);
    const reply = () =>
      tool({
        action: "post-feedback",
        galleryEntryId: "e1",
        replyTo: "f-2",
        note: "Seen.",
      });
    expect(await reply()).toMatchObject({
      ok: false,
      error: { code: "GALLERY_FEEDBACK_UNCONFIRMED", recovery: "retry" },
    });
    expect(await reply()).toMatchObject({ ok: true, feedbackId: "reply-b" });
    expect(server.intents).toEqual([
      "/api/gallery/e1/reviews/f-2/replies/intent",
    ]);
    expect(server.keys).toEqual(["key-1", "key-1"]);
  });

  it("refuses a stale version, a comment's reasons and an unknown device before posting, and names the Gallery's refusals", async () => {
    const server = gallery();
    const tool = await agent(server);
    const post = (over: object) =>
      tool({
        action: "post-feedback",
        galleryEntryId: "e1",
        note: "x",
        ...over,
      });
    expect(await post({ previewRevision: "v1" })).toMatchObject({
      ok: false,
      error: { code: "GALLERY_FEEDBACK_STALE", recovery: "refresh" },
    });
    expect(await post({ flags: ["ugly"] })).toMatchObject({
      ok: false,
      error: { code: "GALLERY_FEEDBACK_INVALID", recovery: "fix-input" },
    });
    expect(await post({ device: "Q9" })).toMatchObject({
      ok: false,
      error: {
        code: "GALLERY_DEVICE_NOT_FOUND",
        message: expect.stringContaining("MB"),
      },
    });
    expect(await post({ replyTo: "nobody" })).toMatchObject({
      ok: false,
      error: { code: "GALLERY_FEEDBACK_NOT_FOUND" },
    });
    expect(server.sent).toEqual([]);

    const signedOut = gallery(undefined, { signedIn: false });
    expect(
      await (
        await agent(signedOut)
      )({
        action: "post-feedback",
        galleryEntryId: "e1",
        note: "x",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "SIGN_IN_REQUIRED", recovery: "sign-in" },
    });
    expect(signedOut.sent).toEqual([]);

    const own = await agent(gallery({ status: 403, error: "own-entry" }));
    expect(
      await own({
        action: "post-feedback",
        galleryEntryId: "e1",
        kind: "issue",
        note: "x",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "GALLERY_FEEDBACK_OWN_ENTRY", recovery: "fix-input" },
    });
  });
});
