import { AgentGalleryEntrySummarySchema } from "@icm/agent-adapter";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { expect, it, vi } from "vitest";
import {
  checkedGalleryCard,
  galleryCardModel,
  galleryCardEvidenceDigest,
  routeGalleryCardModel,
  type GalleryCardEvidence,
} from "./gallery-card-model";
import { callGallery } from "./gallery-requests";
import { GalleryDO } from "./index";
import { dividerProjectText } from "./gallery-simulation-checks.test-support";
import {
  environment,
  environmentWithStructuredCards,
  makerOf,
  ORIGIN,
  ownerAccountOf,
  route,
  projectText,
  submissionRequest,
  submitOne,
  type Harness,
} from "./gallery.test-support";

function textWithTestbench(deck: string) {
  const project = parseProject(
    dividerProjectText("Mixed analyses", "vmid > 0.4"),
  );
  const folder = project.simulationFolders[0]!;
  folder.input.files.find((file) => file.path === folder.input.entry)!.text =
    'Mixed analyses\n.include "circuit.spice"\n' + deck + "\n.end\n";
  return serializeProject(project);
}

async function saveMeasurements(
  env: Harness,
  id: string,
  specs: { name: string; value: number; unit: string; expected: string }[],
) {
  const cookie = await ownerAccountOf(env);
  const path = ORIGIN + "/api/gallery/" + id + "/simulation-check";
  const input = await (
    await route(env, new Request(path + "/input", { headers: { cookie } }))
  ).json();
  const saved = await route(
    env,
    new Request(path, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({
        projectDigest: input.projectDigest,
        testbenchDigest: input.testbenchDigest,
        status: "pass",
        checkedAt: "2026-11-25T00:00:00Z",
        folders: [
          {
            name: "Divider DC",
            status: "pass",
            specs: specs.map((spec) => ({ ...spec, judgment: "pass" })),
          },
        ],
      }),
    }),
  );
  expect(saved.status, await saved.clone().text()).toBe(200);
  await callGallery(env, "refresh-gallery-cards", {});
}

async function publicSummary(env: Harness, id: string) {
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}?summary=1`),
  );
  expect(response.status).toBe(200);
  return (await response.json()).entry;
}

function authorLiteral(
  messages: { content: string }[],
  value: string,
  unit: string,
) {
  const { authorEvidence } = JSON.parse(messages[1]!.content) as {
    authorEvidence: {
      quote: string;
      quantities: { id: string; value: string; unit: string }[];
    }[];
  };
  for (const evidence of authorEvidence) {
    const literal = evidence.quantities.find(
      (quantity) => quantity.value === value && quantity.unit === unit,
    );
    if (literal) return { id: literal.id, quote: evidence.quote };
  }
  throw new Error(`No cited author literal ${value} ${unit}`);
}

it("requires the regional sync credential for the shared model endpoint", async () => {
  const run = vi.fn(async () => ({ response: { readings: [] } }));
  const env = {
    ...environment(),
    RESOURCE_REGION: "overseas" as const,
    RESOURCE_SYNC_TOKEN: "test-regional-token",
    GALLERY_AI: { run },
  };
  const publication = await submitOne(env, "Fixture");
  const source = await callGallery<GalleryCardEvidence>(
    env,
    "card-model-evidence",
    { id: publication },
  );
  expect(source.status).toBe(200);
  const digest = galleryCardEvidenceDigest(source.payload);
  const request = (token?: string, candidateDigest = digest) =>
    new Request(ORIGIN + "/api/resource-actions/card-summary", {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: JSON.stringify({
        entryId: publication,
        digest: candidateDigest,
      }),
    });
  expect((await routeGalleryCardModel(request(), env))?.status).toBe(404);
  expect(
    (
      await routeGalleryCardModel(
        request(env.RESOURCE_SYNC_TOKEN, "0".repeat(64)),
        env,
      )
    )?.status,
  ).toBe(409);
  expect(run).not.toHaveBeenCalled();
  const accepted = await routeGalleryCardModel(
    request(env.RESOURCE_SYNC_TOKEN),
    env,
  );
  expect(accepted?.headers.get("cache-control")).toBe("no-store");
  expect(await accepted?.json()).toEqual({ readings: [] });
});

it("copies a matching saved public summary without calling the model again", async () => {
  const description = "For this run VDD is 3.3 V. DC gain is 62 dB.";
  const run = vi.fn(async () => ({
    response: {
      readings: [
        {
          source: "author",
          label: "DC gain",
          value: "62",
          unit: "dB",
          quote: description,
          conditions: ["VDD is 3.3 V"],
        },
      ],
    },
  }));
  const modelEnv = { GALLERY_AI: { run } };
  const env = {
    ...environment({}, modelEnv),
    ...modelEnv,
    RESOURCE_REGION: "overseas" as const,
  };
  const submitted = await route(
    env,
    submissionRequest(
      {
        name: "Regional amplifier",
        description,
        projectText: projectText("Regional amplifier"),
      },
      { cookie: await makerOf(env) },
    ),
  );
  expect(submitted.status).toBe(201);
  const { id } = await submitted.json();
  const evidence = {
    publication: "Regional amplifier",
    description,
    structured: [],
  };
  const digest = galleryCardEvidenceDigest(evidence);
  const path =
    ORIGIN + "/api/resource-actions/card-summary?entryId=" + id + "&digest=";
  const answerAt = (requestedDigest: string) =>
    routeGalleryCardModel(new Request(path + requestedDigest), env);
  expect((await answerAt(digest))?.status).not.toBe(200);
  expect(run).toHaveBeenCalledTimes(0);
  await callGallery(env, "refresh-gallery-cards", {});
  expect(run).toHaveBeenCalledTimes(1);
  expect((await answerAt("0".repeat(64)))?.status).toBe(409);
  env.gallerySql.exec(
    "UPDATE gallery_card_summaries SET evidence_digest=NULL WHERE id=?",
    id,
  );
  expect((await answerAt(digest))?.status).toBe(404);
  await callGallery(env, "refresh-gallery-cards", {});
  expect(run).toHaveBeenCalledTimes(1);

  const copied = await (await answerAt(digest))?.json();
  expect(checkedGalleryCard(evidence, copied)?.card).toMatchObject({
    metrics: ["DC gain 62 dB"],
    conditions: ["VDD is 3.3 V"],
  });
  expect(run).toHaveBeenCalledTimes(1);
  env.gallerySql.exec(
    "UPDATE gallery_entries SET description='Gain 64 dB.' WHERE id=?",
    id,
  );
  expect((await answerAt(digest))?.status).toBe(404);
  // An earlier Worker version stores proof without touching the digest column.
  env.gallerySql.exec(
    "UPDATE gallery_card_summaries SET ready_at=NULL,proof=? WHERE id=?",
    JSON.stringify({
      readings: [
        {
          source: "author",
          label: "Gain",
          value: "64",
          unit: "dB",
          quote: "Gain 64 dB.",
          conditions: [],
        },
      ],
    }),
    id,
  );
  await callGallery(env, "refresh-gallery-cards", {});
  expect((await answerAt(digest))?.status).toBe(409);
  const revised = await answerAt(
    galleryCardEvidenceDigest({ ...evidence, description: "Gain 64 dB." }),
  );
  expect(await revised?.json()).toMatchObject({ readings: [{ value: "64" }] });
  env.gallerySql.exec(
    "UPDATE gallery_entries SET status='rejected' WHERE id=?",
    id,
  );
  expect((await answerAt(digest))?.status).toBe(404);
});

it("uses the work point attached to the published reading", async () => {
  const env = environment(
    {},
    {
      GALLERY_AI: {
        async run(_model, { messages, response_format }) {
          expect(response_format).toMatchObject({
            type: "json_schema",
            json_schema: { required: ["structuredIds", "authorReadings"] },
          });
          const source = authorLiteral(messages, "62", "dB");
          expect(source.quote).toBe("At a 3.3 V supply, DC gain is 62 dB.");
          return {
            response: JSON.stringify({
              structuredIds: [],
              authorReadings: [
                {
                  label: "DC gain",
                  id: source.id,
                  conditions: ["3.3 V supply"],
                },
              ],
            }),
          };
        },
      },
    },
  );
  const submitted = await route(
    env,
    submissionRequest(
      {
        name: "Amplifier",
        description: "Nominal VDD 1.8 V. At a 3.3 V supply, DC gain is 62 dB.",
        projectText: projectText("Amplifier"),
      },
      { cookie: await makerOf(env) },
    ),
  );
  expect(submitted.status).toBe(201);
  const { id } = await submitted.json();
  await callGallery(env, "refresh-gallery-cards", {});
  expect((await publicSummary(env, id)).card).toEqual({
    source: "author",
    metrics: ["DC gain 62 dB"],
    conditions: ["3.3 V supply"],
  });
});

it("publishes the load, corner and temperature cited for the Ahuja readings", async () => {
  const description =
    "Nominal VDD 1.8 V. Into 5 pF at tt, 27 °C: 75.3 dB gain, 27 MHz unity-gain frequency, 67° phase margin. The worst corner over the sweep reaches 66.6 dB.";
  const env = environment(
    {},
    {
      GALLERY_AI: {
        async run(_model, { messages }) {
          const conditions = [
            authorLiteral(messages, "5", "pF").id,
            "tt",
            authorLiteral(messages, "27", "°C").id,
          ];
          return {
            response: {
              structuredIds: [],
              authorReadings: [
                {
                  label: "Gain",
                  id: authorLiteral(messages, "75.3", "dB").id,
                  conditions,
                },
                {
                  label: "Unity-gain frequency",
                  id: authorLiteral(messages, "27", "MHz").id,
                  conditions,
                },
                {
                  label: "Phase margin",
                  id: authorLiteral(messages, "67", "°").id,
                  conditions,
                },
              ],
            },
          };
        },
      },
    },
  );
  const name = "Two-stage Ahuja compensated op amp";
  const submitted = await route(
    env,
    submissionRequest(
      { name, description, projectText: projectText(name) },
      { cookie: await makerOf(env) },
    ),
  );
  expect(submitted.status).toBe(201);
  const { id } = await submitted.json();
  await callGallery(env, "refresh-gallery-cards", {});
  expect(await publicSummary(env, id)).toMatchObject({
    card: {
      source: "author",
      metrics: [
        "Gain 75.3 dB",
        "Unity-gain frequency 27 MHz",
        "Phase margin 67°",
      ],
      conditions: ["5 pF", "tt", "27 °C"],
    },
    cardSummaryReady: true,
  });
});

it("rejects a reading's own evidence ID as its working point", async () => {
  const evidence = {
    publication: "Amplifier",
    description: "DC gain is 62 dB.",
    structured: [],
  };
  const model = galleryCardModel({
    GALLERY_AI: {
      async run(_model, { messages }) {
        const { id } = authorLiteral(messages, "62", "dB");
        return {
          response: {
            structuredIds: [],
            authorReadings: [{ label: "DC gain", id, conditions: [id] }],
          },
        };
      },
    },
  });
  const output = await model?.(evidence, "entry");
  expect(checkedGalleryCard(evidence, output)?.card).toBeUndefined();
});

it("asks the model for a shared working point on the already checked readings' own sentence", async () => {
  const quote =
    "Into 5 pF at tt, 27 °C: 75.3 dB gain, 27 MHz unity-gain frequency, 67° phase margin.";
  const evidence = {
    publication: "Ahuja op amp",
    description: "Nominal VDD 1.8 V. " + quote + " Plain Miller needs 3.5 pF.",
    structured: [],
  };
  const prior = JSON.stringify({
    readings: [
      {
        source: "author",
        label: "Gain",
        value: "75.3",
        unit: "dB",
        quote: "75.3 dB gain",
      },
      {
        source: "author",
        label: "Unity-gain frequency",
        value: "27",
        unit: "MHz",
        quote: "27 MHz unity-gain frequency",
      },
      {
        source: "author",
        label: "Phase margin",
        value: "67",
        unit: "°",
        quote: "67° phase margin",
      },
    ],
  });
  const model = galleryCardModel({
    GALLERY_AI: {
      async run(_model, { messages, response_format }) {
        expect(JSON.parse(messages[1]!.content)).toMatchObject({ quote });
        expect(response_format.json_schema.required).toEqual([
          "load",
          "corner",
          "temperature",
        ]);
        return {
          response: { load: "5 pF", corner: "tt", temperature: "27 °C" },
        };
      },
    },
  });
  const output = await model?.(evidence, "947zh4nn9r", prior);
  const result = checkedGalleryCard(evidence, output);
  expect(result?.card).toMatchObject({
    source: "author",
    metrics: [
      "Gain 75.3 dB",
      "Unity-gain frequency 27 MHz",
      "Phase margin 67°",
    ],
    conditions: ["5 pF", "tt", "27 °C"],
  });
  expect(result?.proof.readings).toEqual(
    Array.from({ length: 3 }, () => expect.objectContaining({ quote })),
  );
});

it.each([
  {
    description: "For the following test VDD is 3.3 V. DC gain is 62\u202fdB.",
    label: "DC gain",
    value: "62",
    unit: "dB",
    conditions: ["VDD is 3.3 V"],
    metric: "DC gain 62 dB",
  },
  {
    description: "直流增益为62dB左右。",
    label: "DC gain",
    value: "62",
    unit: "dB",
    conditions: [],
    metric: "DC gain 62 dB",
  },
  {
    description: "整级的增益误差为−0.21%。",
    label: "Gain error",
    value: "−0.21",
    unit: "%",
    conditions: [],
    metric: "Gain error −0.21%",
  },
])("indexes the original printed figure in $description", async (fixture) => {
  const evidence = {
    publication: "Fixture amplifier",
    description: fixture.description,
    structured: [],
  };
  const model = galleryCardModel({
    GALLERY_AI: {
      async run(_model, { messages }) {
        const source = authorLiteral(messages, fixture.value, fixture.unit);
        return {
          response: {
            structuredIds: [],
            authorReadings: [
              {
                id: source.id,
                label: fixture.label,
                conditions: fixture.conditions,
                ...(fixture.conditions.length
                  ? { contextQuote: fixture.description }
                  : {}),
              },
            ],
          },
        };
      },
    },
  });
  const answer = await model?.(evidence, "entry");
  expect(checkedGalleryCard(evidence, answer)?.card).toMatchObject({
    source: "author",
    metrics: [fixture.metric],
    conditions: fixture.conditions,
  });
});

it("resumes the historical pass after a publication starts a shorter one", async () => {
  const env = environment();
  const cookie = await makerOf(env);
  const oldId = await submitOne(env, "Historical amplifier", { cookie });
  const newId = await submitOne(env, "New amplifier", { cookie });
  env.gallerySql.exec(
    "UPDATE gallery_entries SET description='Gain 62 dB.' WHERE id IN (?,?)",
    oldId,
    newId,
  );
  env.gallerySql.exec(
    "UPDATE gallery_card_summaries SET priority=1,legacy=1 WHERE id=?",
    oldId,
  );
  const started = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const store = new GalleryDO(
    {
      ...env.galleryStoreStates.get("gallery")!,
      waitUntil(promise: Promise<unknown>) {
        void promise;
      },
    },
    {
      GALLERY_AI: {
        async run(_model, { messages }) {
          if (
            JSON.parse(messages[1]!.content).publication === "New amplifier"
          ) {
            started.resolve();
            await first.promise;
          }
          return { response: { readings: [] } };
        },
      },
    },
  );
  store.refreshPublicationCards();
  await started.promise;
  const refresh = store.fetch(
    new Request("https://gallery/refresh-gallery-cards", {
      method: "POST",
      body: "{}",
    }),
  );
  first.resolve();
  expect((await refresh).status).toBe(200);
  expect((await publicSummary(env, newId)).cardSummaryReady).toBe(true);
  expect((await publicSummary(env, oldId)).cardSummaryReady).toBe(true);
});

it("keeps cited author readings when structured records do not qualify", async () => {
  const evidence: GalleryCardEvidence = {
    publication: "Composite amplifier",
    description:
      "The complete amplifier has a DC gain of 62 dB and offset +3 mV.",
    topCell: "composite",
    structured: [
      {
        id: "0/measured/0",
        folderIndex: 0,
        source: "measured",
        name: "block_gain",
        label: "Gain",
        value: 76,
        unit: "dB",
        folder: "Internal test",
        roots: ["block"],
        conditions: [],
        provenance: { checkedAt: "2026-11-25T00:00:00Z" },
      },
    ],
  };
  const model = galleryCardModel({
    GALLERY_AI: {
      async run(_model, { messages }) {
        expect(messages[0]?.content).toContain(
          "When no structured reading qualifies",
        );
        return {
          response: {
            structuredIds: ["0/measured/0", "0/measured/1", "0/measured/2"],
            authorReadings: [
              {
                label: "DC gain",
                value: "62",
                unit: "dB",
                quote: evidence.description,
                conditions: [],
              },
              {
                label: "Offset",
                value: "+3",
                unit: "mV",
                quote: evidence.description,
                conditions: [],
              },
            ],
          },
        };
      },
    },
  });
  expect(
    checkedGalleryCard(evidence, await model?.(evidence, "entry"))?.card,
  ).toMatchObject({
    source: "author",
    metrics: ["DC gain 62 dB", "Offset +3 mV"],
  });
});

it("reassesses earlier model decisions while retaining legacy coverage", async () => {
  const env = environmentWithStructuredCards();
  const cookie = await makerOf(env);
  const id = await submitOne(env, "Earlier decision", { cookie });
  env.gallerySql.exec(
    "UPDATE gallery_entries SET description='Gain 62 dB.' WHERE id=?",
    id,
  );
  env.gallerySql.exec(
    "UPDATE gallery_card_summaries SET ready_at=NULL,attempts=2,legacy=1,proof='{}' WHERE id=?",
    id,
  );
  env.gallerySql.exec(
    "DELETE FROM data_migrations WHERE id='2026-12-06-gallery-card-literal-evidence'",
  );
  expect((await publicSummary(env, id)).cardSummaryReady).toBe(true);
  new GalleryDO(env.galleryStoreStates.get("gallery")!);
  const waiting = env.gallerySql
    .exec(
      "SELECT ready_at,attempts,legacy,proof FROM gallery_card_summaries WHERE id=?",
      id,
    )
    .one();
  expect(waiting).toEqual({ ready_at: 0, attempts: 0, legacy: 1, proof: null });
  await callGallery(env, "refresh-gallery-cards", {});
  expect((await publicSummary(env, id)).cardSummaryReady).toBe(true);
  new GalleryDO(env.galleryStoreStates.get("gallery")!);
  expect((await publicSummary(env, id)).cardSummaryReady).toBe(true);
});

it.each([
  ["Density is 62 dB·Hz.", "62", "dB"],
  ["Spectrum is 4 V^2/Hz.", "4", "V"],
  ["Density is 62 dB-Hz.", "62", "dB"],
  ["Offset is − 4 mV.", "4", "mV"],
  ["Gain is 1 500 dB.", "500", "dB"],
])("rejects a truncated quantity in %s", async (quote, value, unit) => {
  const env = environment(
    {},
    {
      GALLERY_AI: {
        async run() {
          return {
            response: {
              readings: [
                {
                  source: "author",
                  label: "Reading",
                  value,
                  unit,
                  quote,
                },
              ],
            },
          };
        },
      },
    },
  );
  const result = await route(
    env,
    submissionRequest(
      {
        name: "Instrument",
        description: quote,
        projectText: projectText("Instrument"),
      },
      { cookie: await makerOf(env) },
    ),
  );
  const { id } = await result.json();
  expect((await publicSummary(env, id)).cardSummaryReady).toBeUndefined();
  await callGallery(env, "refresh-gallery-cards", {});
  const summary = await publicSummary(env, id);
  expect(summary.cardSummaryReady).toBe(true);
  expect(summary.card).toBeUndefined();
});

it("omits a reading whose proposed working point is missing from its quote", async () => {
  const quote = "At a 3.3 V supply, DC gain is 62 dB.";
  const env = environment(
    {},
    {
      GALLERY_AI: {
        async run() {
          return {
            response: {
              readings: [
                {
                  source: "author",
                  label: "DC gain",
                  value: "62",
                  unit: "dB",
                  quote,
                  conditions: ["VDD 3.3 V"],
                },
              ],
            },
          };
        },
      },
    },
  );
  const result = await route(
    env,
    submissionRequest(
      {
        name: "Amplifier",
        description: "Nominal VDD 1.8 V. " + quote,
        projectText: projectText("Amplifier"),
      },
      { cookie: await makerOf(env) },
    ),
  );
  const { id } = await result.json();
  await callGallery(env, "refresh-gallery-cards", {});
  expect((await publicSummary(env, id)).card).toBeUndefined();
});

it("supplies the measurement expression at each structured reading and respects an empty selection", async () => {
  const model = vi.fn(
    async (_name, { messages }: { messages: { content: string }[] }) => {
      const { structured } = JSON.parse(
        messages[1]?.content ?? "{}",
      ) as GalleryCardEvidence;
      expect(structured).toEqual([
        expect.objectContaining({
          name: "gain",
          value: "> 50",
          unit: "dB",
          measurement: "meas dc gain find v(amp_internal) at=1",
        }),
      ]);
      return { response: { readings: [] } };
    },
  );
  const env = environment({}, { GALLERY_AI: { run: model } });
  const id = await submitOne(env, "Publication with an embedded amplifier", {
    text: textWithTestbench(`VBIAS VDD 0 DC 1.8
.control
dc VBIAS 0 2 0.1
* @spec gain > 50 unit=dB label="Gain"
meas dc gain find v(amp_internal) at=1
.endc`),
  });
  const pending = await publicSummary(env, id);
  expect(pending.hasSimulationMaterials).toBe(true);
  expect(pending.card).toBeUndefined();
  await callGallery(env, "refresh-gallery-cards", {});
  expect(model).toHaveBeenCalledOnce();
  expect(await publicSummary(env, id)).toMatchObject({
    cardSummaryReady: true,
  });
  expect((await publicSummary(env, id)).card).toBeUndefined();
});

it("renders the selected whole-circuit figures and rejects an uncited or altered number", async () => {
  const mdacQuote =
    "With vcm = 0.9 V, vref = 0.4 V, 0.5 pF load, 25 MS/s (19.5 ns hold): gain error −0.21 %, offset +4 mV.";
  const sarQuote =
    "6-bit 100 MS/s asynchronous SAR ADC with bootstrapped differential CDAC (SKY130).";
  const env = environment(
    {},
    {
      GALLERY_AI: {
        async run(_name, { messages }) {
          const { description } = JSON.parse(messages[1]!.content);
          const select = (
            label: string,
            value: string,
            unit: string,
            conditions: string[] = [],
          ) => ({
            label,
            id: authorLiteral(messages, value, unit).id,
            conditions,
          });
          return {
            response: description.includes("folded cascode")
              ? {
                  structuredIds: [],
                  authorReadings: [
                    select("Gain error", "−0.21", "%", [
                      "0.5 pF load",
                      "25 MS/s",
                    ]),
                    select("Offset", "+4", "mV", ["0.5 pF load", "25 MS/s"]),
                    select("Error", "61", "dB", ["1.8 V"]),
                  ],
                }
              : {
                  structuredIds: [],
                  authorReadings: [
                    select("Resolution", "6", "bit"),
                    select("Sample rate", "100", "MS/s"),
                    { label: "Offset", id: "a9999", conditions: [] },
                  ],
                  process: { text: "SKY130", quote: sarQuote },
                },
          };
        },
      },
    },
  );
  const cookie = await makerOf(env);
  async function publish(name: string, description: string) {
    const response = await route(
      env,
      submissionRequest(
        {
          name,
          description,
          projectText: projectText(name),
        },
        { cookie },
      ),
    );
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  }
  const mdac = await publish(
    "1.5-bit pipeline ADC stage (MDAC)",
    "Nominal 1.8 V. The folded cascode op amp has 61 dB gain and 74° phase margin. " +
      mdacQuote,
  );
  const sar = await publish("6-bit asynchronous SAR ADC", sarQuote);
  await callGallery(env, "refresh-gallery-cards", {});
  expect((await publicSummary(env, mdac)).card).toMatchObject({
    source: "author",
    metrics: ["Gain error −0.21%", "Offset +4 mV"],
    conditions: ["0.5 pF load", "25 MS/s"],
  });
  expect((await publicSummary(env, sar)).card).toMatchObject({
    source: "author",
    metrics: ["Resolution 6 bit", "Sample rate 100 MS/s"],
    conditions: ["SKY130"],
  });
});

it("discards inference when sharing is turned off during a run", async () => {
  const requested = Promise.withResolvers<string>();
  const answer = Promise.withResolvers<unknown>();
  const requests: string[] = [];
  const env = environment(
    {},
    {
      GALLERY_AI: {
        async run(_name, { messages }) {
          const input = messages[1]!.content;
          requests.push(input);
          if (requests.length > 1) return { response: { readings: [] } };
          requested.resolve(input);
          return answer.promise;
        },
      },
    },
  );
  const name = "Divider";
  const text = dividerProjectText(
    name,
    'vmid range 0.45 0.55 unit=V label="Midpoint"',
  );
  const cookie = await makerOf(env);
  const id = await submitOne(env, name, { text, cookie });
  const pending = callGallery(env, "refresh-gallery-cards", {});
  const firstInput = JSON.parse(await requested.promise);
  expect(firstInput.structured).toEqual([
    expect.objectContaining({ value: "[0.45, 0.55]", unit: "V" }),
  ]);
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}`, {
      method: "PUT",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({
        name,
        projectText: text,
        description: "Public description.",
        publicSimulation: false,
      }),
    }),
  );
  expect(response.status).toBe(200);
  answer.resolve({
    response: {
      readings: [{ source: "structured", id: firstInput.structured[0].id }],
    },
  });
  await pending;
  const current = await publicSummary(env, id);
  expect(current).not.toHaveProperty("card");
  expect(current).not.toHaveProperty("hasSimulationMaterials");
  await callGallery(env, "refresh-gallery-cards", {});
  expect(JSON.parse(requests[1]!).structured).toEqual([]);
  expect((await publicSummary(env, id)).card).toBeUndefined();
});

it("shows the work point of the selected readings when two DC sweeps share a folder", async () => {
  const env = environmentWithStructuredCards("0/measured/0", "0/measured/1");
  const id = await submitOne(env, "Synthetic sensor", {
    cookie: await makerOf(env),
    text: textWithTestbench(`VBIAS VDD 0 DC 2.4
CLOAD monitor 0 2p
.option temp=44
.control
dc temp -50 150 1
* @spec vlow range 0 2 unit=V label="Output voltage (100 °C) at 110 C (theory 0.25 V)"
meas dc vlow find v(monitor) at=-30
* @spec vout_at_95C range 0 2 unit=V
meas dc vout_at_95C find v(monitor) at=110
option temp=31
dc VBIAS 2 2.8 0.05
* @spec supply range 0 2 unit=V label="Line regulation at 31 C"
meas dc supply find v(monitor) at=2.8
.endc`),
  });
  await saveMeasurements(env, id, [
    { name: "vlow", value: 0.27, unit: "V", expected: "[0, 2]" },
    { name: "vout_at_95C", value: 1.16, unit: "V", expected: "[0, 2]" },
    { name: "supply", value: 0.88, unit: "V", expected: "[0, 2]" },
  ]);
  const card = {
    source: "measured",
    metrics: ["Vout @ −30 °C 0.27 V", "Vout @ 110 °C 1.16 V"],
    conditions: ["SKY130", "Load 2 pF", "VDD 2.4 V", "−50 to 150 °C sweep"],
  };
  expect((await publicSummary(env, id)).card).toMatchObject(card);
  const feed = await route(
    env,
    new Request(ORIGIN + "/api/gallery?source=community"),
  );
  expect((await feed.json()).entries[0].card).toMatchObject(card);
});

it("shows the AC operating point and preserves precise frequency and phase values", async () => {
  const env = environmentWithStructuredCards(
    "0/measured/0",
    "0/measured/1",
    "0/measured/2",
  );
  const id = await submitOne(env, "Synthetic amplifier", {
    cookie: await makerOf(env),
    text: textWithTestbench(`VPOS VDD 0 DC 1.8
CloadP 0 outputp 8p
CloadN outputn 0 8p
.option temp=19
.control
ac dec 20 1m 20Meg
* @spec ugbw range 1e6 2e7 unit=Hz label="Differential unity-gain bandwidth with CL=11pF (theory 12 MHz)"
meas ac ugbw when gain_db=0 fall=1
* @spec pm range 10 150 unit=deg label="Phase margin at UGBW with CL=8pF (theory 72 deg)"
meas ac pm find phase when gain_db=0 fall=1
* @spec cross range 0 2 unit=V label="Output voltage"
meas ac cross FIND v(out) WHEN gain_db=0 $ at=9999
option temp=65
dc VPOS 1.4 1.9 0.05
* @spec idd range 0 2 unit=A label="Supply current"
meas dc idd find i(vpos) at=1.8
.endc`),
  });
  await saveMeasurements(env, id, [
    {
      name: "ugbw",
      value: 11818000,
      unit: "Hz",
      expected: "[1000000, 20000000]",
    },
    { name: "pm", value: 75.109, unit: "deg", expected: "[10, 150]" },
    { name: "cross", value: 0.5, unit: "V", expected: "[0, 2]" },
    { name: "idd", value: 1.12, unit: "A", expected: "[0, 2]" },
  ]);
  const entry = await publicSummary(env, id);
  expect(
    AgentGalleryEntrySummarySchema.shape.card.parse(entry.card),
  ).toMatchObject({
    source: "measured",
    metrics: ["UGBW 11.818 MHz", "PM 75.109°", "Vout 0.5 V"],
    conditions: [
      "SKY130",
      "Load 8 pF/output",
      "VDD 1.8 V",
      "19 °C",
      "AC 1 mHz–20 MHz",
    ],
  });
  expect(entry.cardReadings).toEqual([
    { label: "UGBW", value: "11.818 MHz" },
    { label: "PM", value: "75.109°" },
    { label: "Vout", value: "0.5 V" },
  ]);
});

it("refreshes legacy cards while keeping their public materials available", async () => {
  const env = environment(
    {},
    {
      GALLERY_AI: {
        async run(_model, { messages }) {
          return {
            response:
              JSON.parse(messages[1]!.content).description === "Gain 73 dB."
                ? {
                    readings: [
                      {
                        source: "author",
                        label: "Gain",
                        value: "73",
                        unit: "dB",
                        quote: "Gain 73 dB.",
                      },
                    ],
                  }
                : { readings: [{ source: "structured", id: "0/target/0" }] },
          };
        },
      },
    },
  );
  const cookie = await makerOf(env);
  const id = await submitOne(env, "Legacy target", {
    cookie,
    text: dividerProjectText(
      "Legacy target",
      'vmid > 0.4 unit=V label="Midpoint (theory 0.55 V)"',
    ),
  });
  const author = (
    await (
      await route(
        env,
        submissionRequest(
          {
            name: "Author card",
            description: "Gain 73 dB.",
            projectText: projectText("Author card"),
          },
          { cookie },
        ),
      )
    ).json()
  ).id;
  env.gallerySql.exec(
    "UPDATE gallery_card_cache SET card=? WHERE id=?",
    JSON.stringify({
      source: "target",
      metrics: ["Midpoint (theory 0.55 V) > 0.4 V"],
      conditions: ["VDD changed"],
      metricReadings: [{ label: "Internal", value: "8 V" }],
    }),
    id,
  );
  env.gallerySql.exec(
    "UPDATE gallery_card_cache SET card=? WHERE id=?",
    JSON.stringify({
      source: "author",
      metrics: ["Invalid gain 85 dB"],
      conditions: [],
    }),
    author,
  );
  env.gallerySql.exec("DROP TABLE gallery_card_summaries");
  // Open the same SQLite state under an upgraded runtime.
  new GalleryDO(env.galleryStoreStates.get("gallery")!);
  const waiting = await publicSummary(env, id);
  expect(waiting).not.toHaveProperty("card");
  expect(waiting.hasSimulationMaterials).toBe(true);
  expect((await publicSummary(env, author)).card).toBeUndefined();

  await callGallery(env, "refresh-gallery-cards", {});
  expect(await publicSummary(env, id)).toMatchObject({
    card: { source: "target", metrics: ["Midpoint @ 1 V > 0.4 V"] },
    cardReadings: [{ label: "Midpoint @ 1 V", value: "> 0.4 V" }],
  });
  expect((await publicSummary(env, author)).card?.metrics).toEqual([
    "Gain 73 dB",
  ]);
  new GalleryDO(env.galleryStoreStates.get("gallery")!);
  expect((await publicSummary(env, id)).card?.metrics).toEqual([
    "Midpoint @ 1 V > 0.4 V",
  ]);
});

it("uses the explicit deck run for top-level measures and omits a waveform bias", async () => {
  const env = environmentWithStructuredCards();
  const id = await submitOne(env, "Transient supply", {
    cookie: await makerOf(env),
    text: textWithTestbench(`VBIAS VDD 0 DC 1.1 AC 1 PULSE(0 2.2 1n 1n 1n 10n 20n)
Cload out 0 1p
.temp 20
.tran 1n 60n
* @spec peak range 0 3 unit=V label="Output voltage"
.measure tran peak max v(vdd)
.control
option temp=85
run
.endc`),
  });
  await saveMeasurements(env, id, [
    { name: "peak", value: 2.2, unit: "V", expected: "[0, 3]" },
  ]);
  expect((await publicSummary(env, id)).card).toMatchObject({
    source: "measured",
    metrics: ["Vout 2.2 V"],
    conditions: ["SKY130", "Load 1 pF", "85 °C"],
  });
});

it("keeps an AC reading from a previous plot without borrowing the latest temperature or sweep", async () => {
  const env = environmentWithStructuredCards();
  const id = await submitOne(env, "Saved plot", {
    cookie: await makerOf(env),
    text: textWithTestbench(`VDD VDD 0 DC 1.5
.control
option temp=10
ac dec 10 1 100
option temp=80
ac dec 10 10 1k
let earlier = ac1.v(out)
* @spec gain range 0 20 unit=dB label="Gain at 50 Hz"
meas ac gain find earlier at=10
.endc`),
  });
  await saveMeasurements(env, id, [
    { name: "gain", value: 7, unit: "dB", expected: "[0, 20]" },
  ]);
  expect((await publicSummary(env, id)).card).toMatchObject({
    source: "measured",
    metrics: ["Gain 7 dB"],
    conditions: ["SKY130"],
  });
});

it.each([
  {
    analysis: "dc VBIAS 0 2 0.1",
    axis: "dc",
    first: "1",
    second: "2",
    samples: ["1 V", "2 V"],
  },
  {
    analysis: "tran 0.1m 3m",
    axis: "tran",
    first: "1m",
    second: "2m",
    samples: ["1 ms", "2 ms"],
  },
])(
  "keeps each sample coordinate for $analysis",
  async ({ analysis, axis, first, second, samples }) => {
    const env = environmentWithStructuredCards("0/measured/0", "0/measured/1");
    const id = await submitOne(env, "Two samples", {
      cookie: await makerOf(env),
      text: textWithTestbench(`VBIAS VDD 0 DC 1.5
.control
${analysis}
* @spec vout_at_80 range 0 2 unit=V
meas ${axis} vout_at_80 FIND v(out) AT=${first}
* @spec vout_at_90 range 0 2 unit=V
meas ${axis} vout_at_90 FIND v(out) AT = ${second}
.endc`),
    });
    await saveMeasurements(env, id, [
      { name: "vout_at_80", value: 0.5, unit: "V", expected: "[0, 2]" },
      { name: "vout_at_90", value: 1, unit: "V", expected: "[0, 2]" },
    ]);
    expect((await publicSummary(env, id)).card?.metrics).toEqual([
      `Vout @ ${samples[0]} 0.5 V`,
      `Vout @ ${samples[1]} 1 V`,
    ]);
  },
);

it("excludes a thesis title even when the model quotes only the rate line", () => {
  const description =
    "Design of circuit blocks in a 10\nbit SAR ADC at 100 MS/s\nA thesis presented to the university.";
  const card = checkedGalleryCard(
    { publication: "Reference bias", description, structured: [] },
    {
      readings: [
        {
          source: "author",
          label: "Sample rate",
          value: "100",
          unit: "MS/s",
          conditions: [],
          quote: "bit SAR ADC at 100 MS/s",
        },
      ],
    },
  );
  expect(card?.card).toBeUndefined();
});

it("does not read the end of a ratio as a quantity (#3175)", () => {
  const description =
    "Example W/L=4/1 um (NMOS), 10 um / 2 um (PMOS), 54 dB gain.";
  const reading = (label: string, value: string, unit: string) => ({
    source: "author",
    label,
    value,
    unit,
    quote: description,
  });
  const result = checkedGalleryCard(
    { publication: "Op amp", description, structured: [] },
    {
      readings: [
        reading("NMOS W/L", "1", "um"),
        reading("PMOS W/L", "2", "um"),
        reading("Gain", "54", "dB"),
      ],
    },
  );
  expect(result?.card?.metrics).toEqual(["Gain 54 dB"]);
});

it.each([
  "Reference: “A 100 MS/s converter”, ISSCC 2024.",
  "This block is used in a 100 MS/s converter.",
  "The parent system runs at 100 MS/s.",
  "The SAR ADC operates at 100 MS/s.",
  "A bias generator for a 100 MS/s ADC.",
])("keeps only the block's own claim alongside %s", (context) => {
  const description = context + " This bias circuit draws 12 µA.";
  const result = checkedGalleryCard(
    { publication: "Bias circuit", description, structured: [] },
    {
      readings: [
        {
          source: "author",
          label: "Rate",
          value: "100",
          unit: "MS/s",
          quote: "100 MS/s",
        },
        {
          source: "author",
          label: "Current",
          value: "12",
          unit: "µA",
          quote: description,
        },
      ],
    },
  );
  expect(result?.card?.metrics).toEqual(["Current 12 µA"]);
});

it("repairs saved author cards on both public surfaces without changing the publication", async () => {
  const env = environment();
  const cookie = await makerOf(env);
  const sql = env.gallerySql;
  const description =
    "A 100 MS/s converter\nA thesis submitted to the university.";
  const id = await submitOne(env, "Bias circuit", { cookie });
  const quote = "A 100 MS/s converter";
  const digest = galleryCardEvidenceDigest({
    publication: "Bias circuit",
    description,
    structured: [],
  });
  const reading = {
    source: "author",
    label: "Rate",
    value: "100",
    unit: "MS/s",
    quote,
    conditions: [],
  };
  sql.exec(
    "UPDATE gallery_entries SET description=? WHERE id=?",
    description,
    id,
  );
  sql.exec(
    "UPDATE gallery_card_summaries SET ready_at=NULL,card=?,proof=?,evidence_digest=? WHERE id=?",
    JSON.stringify({
      source: "author",
      metrics: ["Rate 100 MS/s"],
      conditions: [],
      metricReadings: [{ label: "Rate", value: "100 MS/s" }],
    }),
    JSON.stringify({ readings: [reading] }),
    digest,
    id,
  );
  sql.exec("DELETE FROM data_migrations WHERE id='2026-12-22-author-metrics'");
  const detail = async () =>
    (
      await route(
        env,
        new Request(ORIGIN + "/api/gallery/" + id + "?publicCard=1"),
      )
    ).json();
  const before = await detail();
  expect(before.measurement.source).toBe("From description");
  new GalleryDO(env.galleryStoreStates.get("gallery")!);
  const after = await detail();
  expect(after.measurement).toBeUndefined();
  expect(after.entry).toMatchObject({
    description,
    revisionId: before.entry.revisionId,
    cardSummaryReady: true,
  });
  expect(after.projectText).toBe(before.projectText);
  const peer = await routeGalleryCardModel(
    new Request(
      ORIGIN +
        "/api/resource-actions/card-summary?entryId=" +
        id +
        "&digest=" +
        digest,
    ),
    {
      ...env,
      RESOURCE_REGION: "overseas" as const,
      GALLERY_AI: { run: vi.fn() },
    },
  );
  expect(await peer?.json()).toMatchObject({ readings: [] });
  new GalleryDO(env.galleryStoreStates.get("gallery")!);
  expect((await detail()).measurement).toBeUndefined();
  // Recovery must be able to replay the original selection after code rollback.
  expect(
    sql.exec("SELECT proof FROM gallery_card_summaries WHERE id=?", id).one(),
  ).toEqual({ proof: JSON.stringify({ readings: [reading] }) });
  const wall = await (
    await route(env, new Request(ORIGIN + "/api/gallery"))
  ).json();
  expect(
    wall.entries.find((e: { id: string }) => e.id === id).card,
  ).toBeUndefined();
});

it.each([
  ["SAR ADC", "The published ADC runs at 100 MS/s."],
  ["SAR ADC", "This converter samples at 100 MS/s."],
  ["ADC", "Reference: A 100 MS/s ADC. This ADC operates at 100 MS/s."],
  ["ADC", "This ADC operates at 100 MS/s, see IEEE reference [1]."],
])("keeps an explicit claim about %s in %s", (publication, description) => {
  expect(
    checkedGalleryCard(
      { publication, description, structured: [] },
      {
        readings: [
          {
            source: "author",
            label: "Rate",
            value: "100",
            unit: "MS/s",
            quote: "100 MS/s",
          },
        ],
      },
    )?.card?.metrics,
  ).toEqual(["Rate 100 MS/s"]);
});

it.each([
  ["Bias generator", "The SAR ADC has a sample rate of 100 MS/s.", false],
  ["Bias generator", "The cited paper reports 100 MS/s.", false],
  ["ADC bias generator", "The ADC operates at 100 MS/s.", false],
  ["SAR ADC", "This ADC achieves 100 MS/s (see IEEE JSSC).", true],
  [
    "Bias generator",
    "The parent system operates at 100 MS/s. This block draws 20 µA.",
    false,
  ],
  ["ADC stage", "The entire ADC runs at 100 MS/s.", false],
  ["Two-stage pipelined ADC", "This ADC samples at 100 MS/s.", true],
  ["Bias generator", "The sampling rate of the host is 100 MS/s.", false],
  ["SAR ADC", "This ADC achieves 100 MS/s, as reported in IEEE JSSC.", true],
  ["ADC stage", "The ADC sampling rate is 100 MS/s.", false],
  ["DAC", "The ADC runs at 100 MS/s.", false],
  [
    "SAR ADC",
    "This ADC runs at 100 MS/s according to IEEE measurements.",
    true,
  ],
])("checks the subject of %s in %s", (publication, description, valid) => {
  const result = checkedGalleryCard(
    { publication, description, structured: [] },
    {
      readings: [
        {
          source: "author",
          label: "Rate",
          value: "100",
          unit: "MS/s",
          quote: description,
        },
      ],
    },
  );
  expect(result?.card?.metrics ?? []).toEqual(valid ? ["Rate 100 MS/s"] : []);
});

it.each([
  // What the circuit is given, not what it achieves.
  ["VDD", "1.8", "V", null],
  ["Supply voltage", "1.8", "V", null],
  ["Load capacitance", "50", "fF", null],
  ["Process", "0.18", "µm", null],
  ["Width", "3", "um", null],
  // A unit the named metric cannot have.
  ["Gain", "1.8", "V", null],
  ["Bandwidth", "27", "C", null],
  ["Phase margin", "3", "um", null],
  ["Power consumption", "136", "µA", null],
  // A number read with the word after it.
  ["Resolution", "1.65", "and", null],
  ["PAE", "3", "rd", null],
  ["Attenuation at cutoff", "3", "dB", "3 dB"],
  ["Gain", "40", "mV/fC", "40 mV/fC"],
  ["Gain", "2", "V/V", "2 V/V"],
  ["Phase margin", "61", "°", "61°"],
  ["Bandwidth", "50", "MHz-Bandwidth", "50 MHz"],
  ["Noise", "40", "nV/√", "40 nV/√Hz"],
  ["Resolution", "12", "bit", "12 bit"],
  ["Pulse width", "20", "ns", "20 ns"],
  ["Load current", "100", "mA", "100 mA"],
  ["Напряжение", "5", "В", "5 В"],
])(
  "shows %s %s %s as a figure only when it is one",
  (label, value, unit, shown) => {
    const quote = `It states ${value}${unit === "°" ? "" : " "}${unit} here.`;
    const checked = checkedGalleryCard(
      { publication: "Op amp", description: quote, structured: [] },
      { readings: [{ source: "author", label, value, unit, quote }] },
    );
    expect(checked?.card?.metrics ?? []).toEqual(
      shown ? [`${label} ${shown}`] : [],
    );
    // The saved selection keeps the author's own spelling, so it checks again.
    if (shown)
      expect(
        checkedGalleryCard(
          { publication: "Op amp", description: quote, structured: [] },
          checked!.proof,
        )?.card,
      ).toEqual(checked!.card);
  },
);
