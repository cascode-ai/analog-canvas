import egress from "./egress.mjs";
import { afterEach, expect, it, vi } from "vitest";
import { pair } from "../../../worker/regional-resource-actions.test-support";
import {
  ORIGIN,
  ownerAccountOf,
  wiredProjectText,
} from "../../../worker/gallery.test-support";

afterEach(() => vi.unstubAllGlobals());

it.each(["comment", "issue"])(
  "posts an AnalogGenie %s through the domestic egress and replays one receipt",
  async (kind) => {
    const { cn, overseas, auth } = await pair();
    const transport = fetch;
    const peer = cn.env.RESOURCE_ACTION_PEER;
    const checks = [];
    // The worker sends a URL. Egress forwards a Request to the test peer.
    vi.stubGlobal("fetch", async (input, init) => {
      if (
        typeof input === "string" &&
        input.startsWith(peer + "/api/resource-sync/")
      ) {
        checks.push(input);
        return egress.fetch(new Request(input, init), {
          PEER_ORIGIN: peer,
          IDENTITY_URL: cn.env.PROJECT_IDENTITY_URL,
        });
      }
      return transport(input, init);
    });
    const path = "/api/gallery/ag-220/reviews";
    const imported = await overseas.route(
      new Request(ORIGIN + "/api/gallery/sources/analoggenie/entries", {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: await ownerAccountOf(auth.source),
          "idempotency-key": "import-review",
        },
        body: JSON.stringify({
          entries: [
            {
              id: "ag-220",
              name: "Amplifier",
              projectText: wiredProjectText(),
            },
          ],
        }),
      }),
    );
    expect((await imported.json()).results[0].ok).toBe(true);
    const { revision } = await (await overseas.call(path)).json();
    const { key } = await (await cn.call(path + "/intent", "POST")).json();
    const post = () =>
      cn.call(path + "/commit", "POST", key, {
        kind,
        revision,
        note: "test",
        anchor: null,
      });
    const first = await post();
    expect(checks).toContain(
      peer + "/api/resource-sync/analoggenie/status?id=ag-220",
    );
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = await first.json();
    expect(receipt.review).toMatchObject({
      entryId: "ag-220",
      kind,
      revision,
      note: "test",
    });
    expect(await (await post()).json()).toEqual(receipt);
    expect((await (await cn.call(path)).json()).items).toHaveLength(1);
  },
);
