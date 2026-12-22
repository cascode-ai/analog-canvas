import { createHash } from "node:crypto";
import { parseProject, serializeCompactProject } from "@icm/project-protocol";
import { unzipSync, strFromU8 } from "fflate";
import { expect, it } from "vitest";
import ota from "../apps/editor/src/examples/five-transistor-ota-sky130.icproj.json" with { type: "json" };
import {
  environment,
  adminOf,
  makerOf,
  submitOne,
  route,
  ORIGIN,
} from "./gallery.test-support";

async function published(shared: boolean, extra = "", v3 = false) {
  const env = environment();
  const source = parseProject(JSON.stringify(ota));
  source.simulationFolders = source.simulationFolders.filter(
    (f) => f.name === "AC response (TT)",
  );
  const { input } = source.simulationFolders[0]!;
  if (v3)
    input.files.find((f) => f.path === input.configPath)!.text = JSON.stringify(
      {
        version: 3,
        environment: {
          profileId: "sky130-core-continuous-ngspice46-v1",
          solver: { reltol: 1e-5 },
        },
      },
    );
  const file = input.files[0]!;
  file.text = file.text.replace(
    ".control",
    extra + "* @spec measure_ac_gain_1k > 80 unit=dB\n.control",
  );
  const id = await submitOne(env, "OTA", {
    text: serializeCompactProject(source),
    publicSimulation: shared,
  });
  const cookie = await adminOf(env);
  const get = (query: string, owner = false) =>
    route(
      env,
      new Request(ORIGIN + "/api/gallery/" + id + query, {
        headers: owner ? { Cookie: cookie } : {},
      }),
    );
  const { entry } = await (await get("?summary=1")).json();
  return { get, entry, id, env, source };
}

it("credits the same drawing repair in Cite and the downloaded CFF", async () => {
  const { get, id, env, source } = await published(true);
  const fixer = await makerOf(env);
  // Ten public contributions qualify another member to repair this drawing.
  for (let i = 0; i < 10; i++)
    await submitOne(env, `Contribution ${i}`, { cookie: fixer });
  const load = source.documents[0]!.instances.find(
    (i) => i.reference === "CL",
  )!;
  load.netlist!.parameters.value = "2p";
  const update = await route(
    env,
    new Request(ORIGIN + "/api/gallery/" + id, {
      method: "PUT",
      headers: {
        Cookie: fixer,
        Origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "OTA",
        description: "d",
        projectText: serializeCompactProject(source),
      }),
    }),
  );
  expect(update.status).toBe(200);
  const { entry } = await (await get("?summary=1")).json();
  const { citation, rights } = await (
    await get("/revisions/" + entry.revisionId)
  ).json();
  expect(citation.text).toContain("owner, maker");
  const zip = await get("?artifact=zip&revisionId=" + entry.revisionId);
  expect(zip.status).toBe(200);
  const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  expect(JSON.parse(strFromU8(files["manifest.json"]!)).rights).toEqual(rights);
  expect(strFromU8(files["CITATION.cff"]!)).toContain(
    'authors:\n  - name: "owner"\n  - name: "maker"\n',
  );
});

it("downloads one exact public revision with its authored Spec and resolved AC input", async () => {
  const { get, entry, id } = await published(true, "* note:\n");
  const response = await get("?artifact=zip&revisionId=" + entry.revisionId);
  expect(response.headers.get("content-type")).toBe("application/zip");
  // Several saved circuits stay apart by title and id (#3177).
  expect(response.headers.get("content-disposition")).toBe(
    `attachment; filename="${id}.zip"; filename*=UTF-8''OTA-${id}.zip`,
  );
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  const read = (name: string) => strFromU8(files[name]!);
  expect(read("CITATION.cff")).toContain("/g/" + id + "/r/" + entry.revisionId);
  expect(read("native/1/run.cir")).toContain("@spec measure_ac_gain_1k > 80");
  expect(read("native/1/circuit.spice")).toContain("CL vout 0 1p");
  const { sha256 } = JSON.parse(read("manifest.json"));
  expect(Object.keys(sha256).sort()).toEqual(
    Object.keys(files)
      .filter((p) => p !== "manifest.json")
      .sort(),
  );
  for (const [path, bytes] of Object.entries(files)) {
    expect(path).toMatch(
      /^(?:[a-zA-Z0-9_.-]+|native\/1\/(?:run.cir|circuit.spice))$/u,
    );
    if (path !== "manifest.json")
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(
        sha256[path],
      );
  }
  expect(read("schematic.svg")).toContain("<svg");
  expect(read("circuit.spice")).toContain("ota_5t");
  const { netlist } = await (await get("?netlist=spice")).json();
  expect(read("circuit.spice")).toBe(netlist.text);
});
it("keeps private tests out of both downloads even for privileged callers and refuses substitution", async () => {
  const { get, entry } = await published(false);
  const query = "&revisionId=" + entry.revisionId;
  expect((await get("?artifact=zip&revisionId=wrong")).status).toBe(409);
  const json = await (await get("?artifact=project" + query, true)).text();
  expect(parseProject(json).simulationFolders).toEqual([]);
  const files = unzipSync(
    new Uint8Array(
      await (await get("?artifact=zip" + query, true)).arrayBuffer(),
    ),
  );
  expect(strFromU8(files["project.icproj.json"]!)).toBe(json);
  expect(Object.keys(files).some((p) => p.startsWith("native/"))).toBe(false);
  expect(JSON.parse(strFromU8(files["manifest.json"]!))).toMatchObject({
    tests: [],
    evidence: null,
  });
});

it("never packages a v3 experiment as an unconfigured two-file pilot", async () => {
  const { get, entry } = await published(true, "", true);
  const response = await get("?artifact=zip&revisionId=" + entry.revisionId);
  const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
  expect(
    JSON.parse(strFromU8(files["manifest.json"]!)).tests[0].native,
  ).toBeNull();
  expect(files["native/1/run.cir"]).toBeUndefined();
  const project = parseProject(strFromU8(files["project.icproj.json"]!));
  const { input } = project.simulationFolders[0]!;
  const config = input.files.find((f) => f.path === input.configPath)!;
  expect(JSON.parse(config.text)).toMatchObject({
    version: 3,
    environment: { solver: { reltol: 1e-5 } },
  });
});

it("does not label changed controls as the portable pilot", async () => {
  const { get, entry } = await published(true, ".option temp=95\n");
  const files = unzipSync(
    new Uint8Array(
      await (
        await get("?artifact=zip&revisionId=" + entry.revisionId)
      ).arrayBuffer(),
    ),
  );
  expect(
    JSON.parse(strFromU8(files["manifest.json"]!)).tests[0].native,
  ).toBeNull();
  expect(strFromU8(files["project.icproj.json"]!)).toContain(".option temp=95");
});
it.each([
  "* client_secret=example-secret",
  "* refresh_token=example-secret",
  "* model=/data/local/device.spice",
  "* api_key=example-secret",
  "* /mnt/storage/model.spi",
])("refuses sensitive source %s", async (line) => {
  const { get, entry } = await published(true, line + "\n");
  expect(
    (await get("?artifact=zip&revisionId=" + entry.revisionId)).status,
  ).toBe(409);
});
