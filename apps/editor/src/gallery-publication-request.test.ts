import { expect, it } from "vitest";
import { galleryPublicationRequest } from "./gallery-publication-request";

it("binds simultaneous clicks to the same prepared publication", async () => {
  const keys: string[] = [];
  const server: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/intent")) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json({ key: "cn_" + crypto.randomUUID() });
    }
    keys.push(new Headers(init?.headers).get("idempotency-key")!);
    return Response.json({ id: "first" });
  };
  const post = () =>
    galleryPublicationRequest(
      "/api/gallery/submissions",
      { method: "POST", body: "{}" },
      server,
      { accountId: "actor" },
    );
  const [one, two] = await Promise.all([post(), post()]);
  expect(await one.json()).toEqual({ id: "first" });
  expect(await two.json()).toEqual({ id: "first" });
  expect(new Set(keys).size).toBe(1);
});
