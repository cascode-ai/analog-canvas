import { expect, it } from "vitest";
import { callGallery } from "./gallery-requests";
import {
  ORIGIN,
  adminOf,
  environment,
  makerOf,
  ownerAccountOf,
  projectText,
  route,
  submissionRequest,
} from "./gallery.test-support";

/** Cites the two figures of a description, as the card writer's model does. */
function citingModel() {
  return {
    GALLERY_AI: {
      async run(
        _name: string,
        { messages }: { messages: { content: string }[] },
      ) {
        const { authorEvidence } = JSON.parse(messages[1]!.content) as {
          authorEvidence: {
            quantities: { id: string; value: string; unit: string }[];
          }[];
        };
        const id = (value: string) =>
          authorEvidence
            .flatMap(({ quantities }) => quantities)
            .find((quantity) => quantity.value === value)!.id;
        return {
          response: {
            structuredIds: [],
            authorReadings: [
              { label: "Sample rate", id: id("10"), conditions: [] },
              { label: "Resolution", id: id("2"), conditions: [] },
            ],
          },
        };
      },
    },
  };
}

it("hides a card's readings by name or all at once, past a rewrite, until shown again", async () => {
  const env = environment({}, citingModel());
  const author = await makerOf(env);
  const admin = await adminOf(env);
  const published = await route(
    env,
    submissionRequest(
      {
        name: "VCO delta-sigma ADC",
        description: "Sample rate 10 MHz with a 2 bit quantizer.",
        projectText: projectText("VCO delta-sigma ADC"),
      },
      { cookie: author },
    ),
  );
  const { id } = (await published.json()) as { id: string };
  await callGallery(env, "refresh-gallery-cards", {});
  const summary = async () =>
    (
      await (
        await route(env, new Request(`${ORIGIN}/api/gallery/${id}?summary=1`))
      ).json()
    ).entry;
  const tile = async () =>
    (
      await (
        await route(env, new Request(`${ORIGIN}/api/gallery?source=community`))
      ).json()
    ).entries.find((entry: { id: string }) => entry.id === id);
  expect((await summary()).card.metrics).toEqual([
    "Sample rate 10 MHz",
    "Resolution 2 bit",
  ]);
  const hide = (body: unknown, headers: Record<string, string>) =>
    route(
      env,
      new Request(`${ORIGIN}/api/gallery/${id}/presentation`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
  const session = (cookie: string) => ({ cookie, origin: ORIGIN });

  expect(
    (await hide({ hiddenReadings: ["Resolution"] }, session(author))).status,
  ).toBe(403);
  for (const body of [
    { hiddenReadings: "some" },
    { hiddenReadings: [1] },
    { hiddenReadings: ["Resolution"], pinned: true },
    { hiddenReadings: Array.from({ length: 13 }, (_, i) => `r${i}`) },
  ]) {
    const refused = await hide(body, session(admin));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "invalid-fields" });
  }

  expect(
    (await hide({ hiddenReadings: ["resolution"] }, session(admin))).status,
  ).toBe(200);
  for (const entry of [await summary(), await tile()]) {
    expect(entry.card.metrics).toEqual(["Sample rate 10 MHz"]);
    expect(entry.cardReadings).toEqual([
      { label: "Sample rate", value: "10 MHz" },
    ]);
    expect(entry.hiddenReadings).toEqual(["resolution"]);
  }

  // A new description sends the card back to its writer; Resolution stays off.
  const edited = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}`, {
      method: "PATCH",
      headers: {
        cookie: author,
        origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "VCO delta-sigma ADC",
        description: "Sample rate 10 MHz with a 2 bit quantizer, SKY130.",
      }),
    }),
  );
  expect(edited.status).toBe(200);
  await callGallery(env, "refresh-gallery-cards", {});
  expect((await summary()).card.metrics).toEqual(["Sample rate 10 MHz"]);

  const token = await (
    await env.authDurable.fetch(
      new Request(`${ORIGIN}/api/auth/owner-tokens`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: await ownerAccountOf(env) },
        body: JSON.stringify({ label: "readings-cli" }),
      }),
    )
  ).json();
  const owner = { Authorization: `Bearer ${token.token}` };
  expect((await hide({ hiddenReadings: "all" }, owner)).status).toBe(200);
  expect((await summary()).card).toBeUndefined();
  expect((await tile()).card).toBeUndefined();
  const managed = await (
    await route(
      env,
      new Request(`${ORIGIN}/api/gallery/presentation`, {
        headers: { cookie: admin },
      }),
    )
  ).json();
  expect(managed.entries).toContainEqual(
    expect.objectContaining({ id, hiddenReadings: "all" }),
  );

  expect((await hide({ hiddenReadings: [] }, owner)).status).toBe(200);
  const shown = await summary();
  expect(shown.card.metrics).toEqual([
    "Sample rate 10 MHz",
    "Resolution 2 bit",
  ]);
  expect(shown.hiddenReadings).toBeUndefined();
});
