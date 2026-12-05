import { AgentGalleryEntrySummarySchema } from "@icm/agent-adapter";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { expect, it } from "vitest";
import { callGallery } from "./gallery-requests";
import { GalleryDO } from "./index";
import { dividerProjectText } from "./gallery-simulation-checks.test-support";
import {
  environment,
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
}

async function publicSummary(env: Harness, id: string) {
  const response = await route(
    env,
    new Request(`${ORIGIN}/api/gallery/${id}?summary=1`),
  );
  expect(response.status).toBe(200);
  return (await response.json()).entry;
}

it("shows only the first measurement's analysis, even when two DC sweeps share a folder", async () => {
  const env = environment();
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
  const env = environment();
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
  const env = environment();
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
    }),
    id,
  );
  // Open the same SQLite state under an upgraded runtime.
  new GalleryDO(env.galleryStoreStates.get("gallery")!);
  const waiting = await publicSummary(env, id);
  expect(waiting).not.toHaveProperty("card");
  expect(waiting.hasSimulationMaterials).toBe(true);
  expect((await publicSummary(env, author)).card?.metrics).toEqual([
    "Gain 73 dB",
  ]);

  await callGallery(env, "refresh-gallery-cards", {});
  expect(await publicSummary(env, id)).toMatchObject({
    card: { source: "target", metrics: ["Midpoint @ 1 V > 0.4 V"] },
    cardReadings: [{ label: "Midpoint @ 1 V", value: "> 0.4 V" }],
  });
  new GalleryDO(env.galleryStoreStates.get("gallery")!);
  expect((await publicSummary(env, id)).card?.metrics).toEqual([
    "Midpoint @ 1 V > 0.4 V",
  ]);
});

it("uses the explicit deck run for top-level measures and omits a waveform bias", async () => {
  const env = environment();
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
  const env = environment();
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
    const env = environment();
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
