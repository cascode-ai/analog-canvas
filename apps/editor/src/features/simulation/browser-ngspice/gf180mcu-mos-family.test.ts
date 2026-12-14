import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  reviewedExternalBindingForMaster,
  reviewedParameterIssues,
} from "@icm/devices";
import { parseProject, serializeProject } from "@icm/project-protocol";
import { liveAgentEditor } from "../../../agent/live-agent-editor.test-support";
import { experiment, exported, importCircuit } from "./gf180mcu.test-support";
import { inProcessWorker, repository } from "./browser-ngspice.test-support";
import type {
  BrowserNgspiceWorkerReply,
  BrowserNgspiceWorkerRequest,
} from "./browser-ngspice-protocol";

const devices = [
  ["nfet_03v3", 3.3, "4u", "0.6u", "0.28u", "0.22u"],
  ["pfet_03v3", 3.3, "4u", "0.6u", "0.28u", "0.22u"],
  ["nfet_03v3_dss", 3.3, "4u", "0.6u", "0.28u", "0.22u"],
  ["pfet_03v3_dss", 3.3, "4u", "0.6u", "0.28u", "0.22u"],
  ["nfet_05v0", 5, "4u", "0.8u", "0.6u", "0.3u"],
  ["pfet_05v0", 5, "4u", "0.8u", "0.5u", "0.3u"],
  ["nfet_06v0", 6, "4u", "0.9u", "0.6u", "0.3u"],
  ["pfet_06v0", 6, "4u", "0.9u", "0.5u", "0.3u"],
  ["nfet_06v0_dss", 6, "4u", "0.9u", "0.6u", "0.3u"],
  ["pfet_06v0_dss", 6, "4u", "0.9u", "0.5u", "0.3u"],
  ["nfet_06v0_nvt", 6, "6u", "2.4u", "1.8u", "0.8u"],
  ["nfet_10v0_asym", 10, "18u", "1.2u", "0.6u", "4u"],
  ["pfet_10v0_asym", 10, "18u", "1.2u", "0.6u", "4u"],
] as const;
const corners = ["typical", "ff", "ss", "fs", "sf"] as const;
const observables = ["gate", "drain", "body", "gm", "op"] as const;
const bounds = { relative: 3e-5, A: 1e-11, S: 1e-10 };
const referencePath =
  "packages/devices/src/processes/installed/qualification/netlists/gf180mcu/mos-family-native.json";
const suitePath =
  "apps/editor/src/features/simulation/browser-ngspice/gf180mcu-mos-family.test.ts";
const assetPath = "packages/devices/src/processes/installed/models/gf180mcu/";
const digest = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

it.each(devices)(
  "keeps %s and its D/G/S/B order through Project interchange",
  async (master, _voltage, width, length, minimumL, minimumW) => {
    const binding = reviewedExternalBindingForMaster(master);
    expect(binding?.symbolId).toBe(master.startsWith("n") ? "nmos" : "pmos");
    expect(binding?.terminals.map((terminal) => terminal.nativeName)).toEqual([
      "d",
      "g",
      "s",
      "b",
    ]);
    if (!binding) throw Error("Missing MOS binding " + master);
    expect(
      reviewedParameterIssues(
        binding,
        { w: minimumW, l: minimumL, nf: "1" },
        "X1",
      ),
    ).toEqual([]);
    expect(
      reviewedParameterIssues(
        binding,
        { w: minimumW, l: minimumL, nf: "2" },
        "X1",
      ),
    ).not.toEqual([]);
    expect(
      reviewedParameterIssues(binding, { w: width, l: "0.1u" }, "X1"),
    ).not.toEqual([]);
    expect(
      reviewedParameterIssues(binding, { w: "4", l: length }, "X1"),
    ).not.toEqual([]);
    expect(
      reviewedParameterIssues(binding, { w: width, l: length, nf: "2" }, "X1"),
    ).toEqual([]);
    const project = await importCircuit([
      "X1 drain gate source body " + master + " ad=0 as={1p+1p}",
      "Xomit drain gate source body " + master,
    ]);
    const spice = exported(project);
    const spectre = exported(project, "spectre");
    expect(spice).toMatch(
      new RegExp(
        "^X1 drain gate source body " + master + "\\b.*\\bad=0\\b",
        "m",
      ),
    );
    expect(spectre).toMatch(
      new RegExp(
        "^X1 \\(drain gate source body\\) " + master + "\\b.*\\bad=0\\b",
        "m",
      ),
    );
    expect(spice).toContain("as={1p+1p}");
    expect(spectre).toContain("1p+1p");
    expect(spice).toMatch(
      new RegExp("^Xomit drain gate source body " + master + "\\r?$", "m"),
    );
  },
);

type NumericEvidence = {
  corner: (typeof corners)[number];
  observable: (typeof observables)[number];
  master: string;
  instance: string;
  case: string;
  arguments: string;
  signedDriveV: number;
  reversed: boolean;
  sweep: number;
  sweepUnit: string;
  unit: "A" | "S";
  reference: number;
  observed: number;
  error: number;
  absoluteTolerance: number;
  relativeTolerance: number;
  pass: boolean;
};

type Channel = {
  master: string;
  case: string;
  arguments: string;
  signedDriveV: number;
  reversed: boolean;
};
type Reference = {
  revision: string;
  fixtureSha256: string;
  simulator: string;
  temperatureC: number;
  tolerances: typeof bounds;
  modelSha256: Record<string, string>;
  deckSha256: Record<(typeof corners)[number], string>;
  channels: Channel[];
  corners: Record<
    (typeof corners)[number],
    Record<
      (typeof observables)[number],
      {
        sweep: number[];
        values: number[][];
      }
    >
  >;
};

function stimulus() {
  const bench = ["Vvg vg 0 0.5 AC 1", "Vvd vd 0 0.5", "Vbv bv 0 -0.2"];
  const calls: string[] = [];
  const channels: (Channel & {
    instance: string;
    probe: string;
    bodyProbe: string;
    nodes: string[];
  })[] = [];
  for (const [index, [master, voltage, width, length]] of devices.entries()) {
    const scale = master.startsWith("n") ? voltage : -voltage;
    bench.push("Eg" + index + " g" + index + " 0 vg 0 " + scale);
    const geometry =
      "w=" +
      width +
      " l=" +
      length +
      " nf=2 ad=4p as=0 pd=20u ps=5u" +
      (master.endsWith("_dss") ? " s_sab=0 d_sab=1u" : "");
    for (const [label, args] of [
      ["default", ""],
      ["fingers", geometry],
      ["multiplier", geometry + " m=2"],
      ["parallel", geometry],
      ["reversed", geometry],
    ] as const) {
      const suffix = index + label;
      const drive = "d" + suffix;
      const reversed = label === "reversed";
      const nodes = [
        reversed ? "VSS" : drive,
        "g" + index,
        reversed ? drive : "VSS",
        "b" + suffix,
      ];
      const instance = "Xu" + suffix;
      bench.push("Ed" + suffix + " bias" + suffix + " 0 vd 0 " + scale);
      bench.push("Vd" + suffix + " bias" + suffix + " " + drive + " 0");
      bench.push(
        "Eb" + suffix + " bulk" + suffix + " 0 bv 0 " + (scale > 0 ? 1 : -1),
      );
      bench.push("Vb" + suffix + " bulk" + suffix + " b" + suffix + " 0");
      calls.push(
        [
          instance,
          ...nodes.map((node) => (node === "VSS" ? "0" : node)),
          master,
          args,
        ]
          .join(" ")
          .trim(),
      );
      if (label === "parallel")
        calls.push(calls.at(-1)!.replace(instance, "Xp" + suffix));
      channels.push({
        master,
        case: label,
        arguments: args,
        signedDriveV: scale,
        reversed,
        instance,
        nodes,
        probe: "i(vd" + suffix + ")",
        bodyProbe: "i(vb" + suffix + ")",
      });
    }
  }
  const probes = channels.map(({ probe }) => probe).join(" ");
  bench.push(
    ".control",
    "dc vvg 0 1 0.25",
    "write out.raw " + probes,
    "set appendwrite",
    "dc vvd 0.025 1 0.325",
    "write out.raw " + probes,
    "dc vbv -0.2 0.55 0.375",
    "write out.raw " + channels.map(({ bodyProbe }) => bodyProbe).join(" "),
    "ac lin 1 1 1",
    "write out.raw " + probes,
    "op",
    "write out.raw " + probes,
    ".endc",
  );
  return { bench, calls, channels };
}

function agrees(actual: number, expected: number, unit: "A" | "S") {
  return (
    Number.isFinite(actual) &&
    Number.isFinite(expected) &&
    Math.abs(actual - expected) <=
      bounds[unit] + bounds.relative * Math.abs(expected)
  );
}

function assertCall(
  netlist: string,
  channel: ReturnType<typeof stimulus>["channels"][number],
) {
  const line = netlist
    .replace(/\r?\n\s*\+\s*/gu, " ")
    .split(/\r?\n/u)
    .find((row) => row.startsWith(channel.instance + " "));
  const expected = [
    channel.instance,
    ...channel.nodes.map((node) => (node === "VSS" ? "0" : node)),
    channel.master,
  ];
  expect(
    line
      ?.trim()
      .split(/\s+/u)
      .slice(0, 6)
      .map((word) => (word.toLowerCase() === "vss" ? "0" : word.toLowerCase())),
  ).toEqual(expected.map((word) => word.toLowerCase()));
  expect(line?.trim().split(/\s+/u).slice(6).sort()).toEqual(
    channel.arguments ? channel.arguments.split(" ").sort() : [],
  );
}

it(
  "measures every native MOS wrapper and deterministic corner in Canvas ngspice",
  { timeout: 150_000 },
  async () => {
    const referenceBytes = readFileSync(new URL(referencePath, repository));
    const native = JSON.parse(referenceBytes.toString()) as Reference;
    expect(native.revision).toBe("84d7b62dc6fb5809ba8db99e76f70d49a7488981");
    expect(native.fixtureSha256).toBe(
      digest(
        readFileSync(
          new URL(
            "packages/devices/src/processes/installed/qualification/netlists/gf180mcu/mos-family-native.py",
            repository,
          ),
          "utf8",
        ).replace(/\r\n/g, "\n"),
      ),
    );
    expect(native.simulator).toMatch(/ngspice-42\b/);
    expect(native.temperatureC).toBe(27);
    expect(native.tolerances).toEqual(bounds);
    expect(Object.keys(native.corners)).toEqual(corners);
    expect(Object.keys(native.modelSha256).sort()).toEqual([
      "design.spice",
      "sm141064.spice",
      "smbb000149.spice",
    ]);
    for (const [file, hash] of Object.entries(native.modelSha256)) {
      expect(
        digest(readFileSync(new URL(assetPath + file, repository))),
        file,
      ).toBe(hash);
    }
    const { bench, calls, channels } = stimulus();
    expect(native.channels).toEqual(
      channels.map(
        ({ master, case: label, arguments: args, signedDriveV, reversed }) => ({
          master,
          case: label,
          arguments: args,
          signedDriveV,
          reversed,
        }),
      ),
    );
    const original = await importCircuit(
      calls.map((call) => call.replace(" nf=2", " nf=1")),
    );
    const { controller, client } = liveAgentEditor({ project: original });
    await client.connect("session-1.code");
    const edited = await client.applyActions(
      channels
        .filter(({ case: label }) => label !== "default")
        .flatMap(({ instance, case: label }) =>
          label === "parallel"
            ? [instance, instance.replace("Xu", "Xp")]
            : [instance],
        )
        .map((instance) => ({
          kind: "set-property" as const,
          target: { kind: "instance" as const, reference: instance },
          set: { nf: "2" },
        })),
    );
    expect(edited.ok, edited.message).toBe(true);
    const reopened = parseProject(serializeProject(controller.project));
    const capture: {
      request?: BrowserNgspiceWorkerRequest;
      started?: Extract<BrowserNgspiceWorkerReply, { kind: "started" }>;
      finished?: Extract<BrowserNgspiceWorkerReply, { kind: "finished" }>;
    } = {};
    const run = await experiment(reopened, bench, (profile) => {
      const worker = inProcessWorker(profile);
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (request) => {
        capture.request = request;
        const listener = worker.onmessage;
        worker.onmessage = (event) => {
          if (event.data.kind === "started") capture.started = event.data;
          if (event.data.kind === "finished") capture.finished = event.data;
          listener?.(event);
        };
        post(request);
      };
      return worker;
    });

    const evidence: NumericEvidence[] = [];
    const replays = [];
    for (const corner of corners) {
      Object.assign(capture, {
        request: undefined,
        started: undefined,
        finished: undefined,
      });
      const { plots, prepared } = await run(corner);
      expect(native.deckSha256[corner]).toMatch(/^[a-f0-9]{64}$/);
      expect(prepared.input.environment.corner).toBe(corner);
      for (const channel of channels) {
        assertCall(prepared.input.netlist, channel);
        if (channel.case === "parallel")
          assertCall(prepared.input.netlist, {
            ...channel,
            instance: channel.instance.replace("Xu", "Xp"),
          });
      }
      const dc = plots.filter((plot) => plot.analysis === "dc");
      const ac = plots.find((plot) => plot.analysis === "ac");
      const op = plots.find((plot) => plot.analysis === "op");
      expect(op).toBeDefined();
      expect(dc).toHaveLength(3);
      expect(ac?.frequencyHz).toEqual([1]);
      for (const [index, observable] of observables.entries()) {
        const expected = native.corners[corner][observable];
        const sweep =
          observable === "gm"
            ? ac!.frequencyHz
            : observable === "op"
              ? [0.5]
              : dc[index]!.sweep.values;
        expect(sweep).toHaveLength(expected.sweep.length);
        sweep.forEach((point, i) =>
          expect(point).toBeCloseTo(expected.sweep[i]!, 12),
        );
        expect(expected.values).toHaveLength(channels.length);
        const unit = observable === "gm" ? "S" : "A";
        channels.forEach((channel, column) => {
          const actual =
            observable === "op"
              ? [
                  -(
                    op!.probes.find((probe) => probe.name === channel.probe)
                      ?.value ?? NaN
                  ),
                ]
              : observable === "gm"
                ? ac!.probes
                    .find((probe) => probe.name === channel.probe)
                    ?.real.map((value) => -value / channel.signedDriveV)
                : dc[index]!.probes.find(
                    (probe) =>
                      probe.name ===
                      (observable === "body"
                        ? channel.bodyProbe
                        : channel.probe),
                  )?.value.map((value) => -value);
          expect(actual, channel.probe).toHaveLength(sweep.length);
          expect(expected.values[column]).toHaveLength(sweep.length);
          actual!.forEach((value, i) => {
            const reference = expected.values[column]![i]!;
            evidence.push({
              corner,
              observable,
              master: channel.master,
              instance: channel.instance,
              case: channel.case,
              arguments: channel.arguments,
              signedDriveV: channel.signedDriveV,
              reversed: channel.reversed,
              sweep: sweep[i]!,
              sweepUnit:
                observable === "gm"
                  ? "Hz"
                  : observable === "body"
                    ? "V (NMOS; negate for PMOS)"
                    : "fraction of signedDriveV",
              unit,
              reference,
              observed: value,
              error: value - reference,
              absoluteTolerance: bounds[unit],
              relativeTolerance: bounds.relative,
              pass: agrees(value, reference, unit),
            });
          });
        });
      }
      expect(capture.request?.profileId).toBe("gf180mcu-ngspice46-v1");
      expect(capture.started?.environment.reproducibility).toBe("pinned");
      expect(capture.started?.environment.simulator.version).toBe("ngspice-46");
      expect(capture.finished?.output.rawfile).toContain("Values:");
      replays.push({
        corner,
        request: capture.request,
        environment: capture.started?.environment,
        rawfile: capture.finished?.output.rawfile,
      });
    }
    if (process.env.GF180_MOS_RESULT_DIR) {
      const target = new URL(
        process.env.GF180_MOS_RESULT_DIR.replace(/\/?$/, "/"),
        repository,
      );
      writeFileSync(
        new URL("mos-observed.json", target),
        JSON.stringify(
          {
            nativeReferenceSha256: digest(referenceBytes),
            browserFixtureSha256: digest(
              readFileSync(new URL(suitePath, repository)),
            ),
            temperatureC: native.temperatureC,
            benchSha256: digest(bench.join("\n")),
            environments: replays.map(({ environment }) => environment),
            evidence,
          },
          null,
          2,
        ) + "\n",
      );
      writeFileSync(
        new URL("mos-replays.json", target),
        JSON.stringify(replays) + "\n",
      );
    }
    // These mutations must be distinguishable even when two native wrappers share cards.
    const first = channels.find((channel) => channel.case === "fingers")!;
    const design = exported(reopened);
    const valid = design
      .split("\n")
      .find((line) => line.startsWith(first.instance + " "))!;
    assertCall(valid, first);
    expect(() =>
      assertCall(valid.replace("nfet_03v3", "pfet_03v3"), first),
    ).toThrow();
    expect(() =>
      assertCall(valid.replace(" " + first.nodes[0] + " ", " VSS "), first),
    ).toThrow();
    expect(() => assertCall(valid.replace("w=4u", "w=4"), first)).toThrow();
    const witness = evidence.filter(
      (row) =>
        row.master === "nfet_10v0_asym" &&
        row.corner === "typical" &&
        row.observable === "drain" &&
        row.sweep > 0.9,
    );
    const forward = witness.find((row) => row.case === "fingers")!;
    const reverse = witness.find((row) => row.case === "reversed")!;
    expect(agrees(forward.observed, reverse.reference, "A")).toBe(false);
    const fast = evidence.find(
      (row) =>
        row.corner === "ff" &&
        row.master === forward.master &&
        row.case === forward.case &&
        row.observable === forward.observable &&
        row.sweep === forward.sweep,
    )!;
    expect(agrees(fast.observed, forward.reference, "A")).toBe(false);

    expect(evidence.length).toBe(
      devices.length * 5 * corners.length * (5 + 4 + 3 + 1 + 1),
    );
    expect(evidence.filter(({ pass }) => !pass)).toEqual([]);
  },
);
