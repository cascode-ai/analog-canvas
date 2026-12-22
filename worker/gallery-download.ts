import { strToU8, zipSync } from "fflate";
import { compileNgspiceSourceSimulation } from "@icm/netlist";
import { parseProject } from "@icm/project-protocol";
import { builtInSymbols, createProjectSymbolResolver } from "@icm/symbols";
import { readsPublishedSimulation, renderPreview } from "./gallery-requests";
import { withTestbench, withoutTestbench } from "./gallery-testbench";
import type { GalleryEntrySummary } from "./gallery-store";
import { drawingAuthors } from "./gallery-citation";
import { spiceNetlistOf } from "./gallery-netlist";
import { restricted } from "./open-circuit";

import { sha256Hex } from "@icm/derived";
import type { SimulationCheck } from "@icm/simulation-service";
import { simulationCheckFolderName } from "@icm/simulation-service";
import { readSimulationExperimentConfig } from "@icm/model";
import lock from "../config/pdk-lock.json" with { type: "json" };

interface Snapshot {
  simulationCheck?: SimulationCheck | null;
  entry?: GalleryEntrySummary & {
    revisionId?: string;
    sources?: readonly unknown[];
  };
  status?: string;
  projectText?: string;
  testbench?: string | null;
}

export async function galleryDownload(url: URL, snapshot: Snapshot) {
  const { entry, status, projectText, testbench } = snapshot;
  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const refuse = (error: string, code = 409) =>
    Response.json({ error }, { status: code, headers });
  if (status !== "public" || !entry || !projectText)
    return refuse("unavailable", 404);
  const revisionId = entry.revisionId;
  const params = url.searchParams;
  if (
    revisionId
      ? revisionId !== params.get("revisionId")
      : params.get("revisionId") !== "unknown" ||
        entry.publicationRevision === undefined ||
        params.get("publication") !== String(entry.publicationRevision)
  )
    return refuse("revision-unavailable");
  const shared = readsPublishedSimulation(status, entry);
  const text = shared
    ? withTestbench(projectText, testbench)
    : withoutTestbench(projectText);
  const project = parseProject(text);
  if (restricted(project, shared)) return refuse("restricted-material");
  if (
    unsafe(text) ||
    project.simulationFolders.some(({ input }) =>
      input.files.some(
        (file) =>
          /\.(?:raw|exe|dll|so|bin|png|jpg|pdf|zip|pem|key)$/iu.test(
            file.path,
          ) || unsafe(file.text),
      ),
    )
  )
    return refuse("unsafe-material");
  if (params.get("artifact") === "project")
    return new Response(text, {
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "Content-Disposition": attachment(entry, ".icproj.json"),
      },
    });
  if (params.get("artifact") !== "zip") return refuse("unknown-format", 400);
  const netlist = spiceNetlistOf(project);
  if ("blocked" in netlist) return refuse("netlist-unavailable");
  const citation = revisionId
    ? "https://analog-canvas.tokenzhang.com/g/" +
      encodeURIComponent(entry.id) +
      "/r/" +
      revisionId
    : null;
  const authors = drawingAuthors(entry.rights);
  if (!authors.length) authors.push(entry.author || "Unknown contributor");
  const cff =
    [
      "cff-version: 1.2.0",
      "message: 'Credit is voluntary under CC0. Check the scope of each grant.'",
      "type: dataset",
      "title: " + JSON.stringify(entry.name),
      "authors:",
      ...authors.map((author) => "  - name: " + JSON.stringify(author)),
      ...(citation
        ? ["url: " + citation, "version: " + JSON.stringify(revisionId)]
        : []),
    ].join("\n") + "\n";
  const files: Record<string, Uint8Array> = {
    "project.icproj.json": strToU8(text),
    "schematic.svg": strToU8(
      await renderPreview(
        project,
        createProjectSymbolResolver(project, builtInSymbols),
      ),
    ),
    "circuit.spice": strToU8(netlist.text),
    "CITATION.cff": strToU8(cff),
  };
  const sky130 = lock.packages.find((p) => p.id === "sky130")!;
  const tests = packageTests(project, files);
  const evidence = matchingEvidence(
    shared ? snapshot.simulationCheck : null,
    projectText,
    testbench,
    tests,
  );
  const rights = entry.rights ?? null;
  const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
  const instructions = `# Public reproduction package

Open project.icproj.json in Analog Canvas. See schematic.svg and the structural circuit.spice.
Saved Testbench sources and Specs live in simulationFolders. See manifest.json for each index, dependency and native entry point. A null native entry means unsupported.
Public evidence: ${evidence ? "see manifest.json (" + evidence.origin + ")" : "no matching report available"}. A successful run can miss a Spec. No independent verification is implied.

## SKY130 OTA AC

Review untrusted SPICE before use. Run only in isolation. No binaries or models are included.
Prepare Linux ngspice 42 (native comparison) or the Canvas profile's 46 and SKY130 ${sky130.version} before disconnecting.
Download ${sky130.url} and verify SHA-256 ${sky130.sha256}.
Gunzip the JSON archive. Base64-decode each files entry under models/ into the same relative path beside run.cir, including models/sky130.lib.spice. Keep the licenses. A missing or different tree invalidates comparison.
From the indicated native directory run ngspice -n -b run.cir. Require both printed measurements. Check the actual circuit.spice bias, supply and load and the run.cir sweep against the reference.
For the pilot use TT, 27 C, 1.8 V, 15 uA, AC 1, 40 points/decade from 1 Hz to 1 GHz. Compare measure_ac_gain_1k within 0.1 dB and measure_ac_ugf (first falling 0 dB crossing) within 1% of a matched reference. In fresh copies change only CL from 1p to 2p and back. Judge each @spec separately.

## Source and permissions

${citation ?? "Unconfirmed revision. No stable citation available."}
Public byline: ${entry.author}. Check each contribution's scope separately for drawing and tests. CC0 credit is voluntary. Dataset terms and third-party rights remain separate.
${json(rights)}
Verify every manifest sha256 value against the corresponding file bytes. Hashes do not prove authorship. Keep this ZIP for offline access.
`;
  files["README.md"] = strToU8(instructions);
  const sha256 = Object.fromEntries(
    Object.entries(files).map(([path, bytes]) => [
      path,
      sha256Hex(new TextDecoder("utf8", { ignoreBOM: true }).decode(bytes)),
    ]),
  );
  const manifest = json({
    version: 1,
    entryId: entry.id,
    revisionId: revisionId ?? null,
    citation,
    rights,
    project: "project.icproj.json",
    schematic: "schematic.svg",
    netlist: "circuit.spice",
    tests,
    evidence,
    sources: entry.sources ?? [],
    // Its effective classification and provenance, as the Gallery reads it.
    classification: entry.classification ?? null,
    publicSimulation: shared,
    pilot: tests.some((t) => t.native) ? { sky130, ngspice: "42" } : null,
    sha256,
  });
  if (unsafe(manifest) || unsafe(instructions))
    return refuse("unsafe-material");
  files["manifest.json"] = strToU8(manifest);
  return new Response(
    zipSync(files, { level: 1, mtime: new Date(2000, 0, 1) })
      .buffer as ArrayBuffer,
    {
      headers: {
        ...headers,
        "Content-Type": "application/zip",
        "Content-Disposition": attachment(entry, ".zip"),
      },
    },
  );
}

/** A file named by the circuit's title and id, in any script (#3177). */
function attachment(entry: { id: string; name: string }, extension: string) {
  const title = Array.from(
    entry.name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}]+/gu, "-"),
  )
    .slice(0, 60)
    .join("")
    .replace(/^-+|-+$/gu, "");
  const name = (title ? title + "-" : "") + entry.id + extension;
  return `attachment; filename="${entry.id}${extension}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function pilotDeck(text: string) {
  const commands = text
    .split(/\r?\n/u)
    .filter((line) => !line.trimStart().startsWith("*"))
    .join("\n")
    .trim();
  return (
    sha256Hex(commands) ===
    "b31b8e016b3bfae46ce1a5748e1885d9bee8ff87f5eb027524c20c788b999f46"
  );
}

function unsafe(text: string) {
  return /(?:file:\/\/|(?:^|[\s="'(])[a-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:home|Users|tmp|opt|var|root|mnt|etc|srv|private|Volumes)\/|(?:^|[\s="'(])\/[\w.-]+\/|Bearer\s+\S+|-----BEGIN .*PRIVATE KEY|(?:api[_-]?key|client[_-]?secret|sourceReceipts|(?:access|refresh|auth)[_-]?token|password|credentials|authorization)["']?\s*[:=]|(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}|data:image\/)/imu.test(
    text.replaceAll("https://", "").replaceAll("http://", ""),
  );
}

function packageTests(
  project: ReturnType<typeof parseProject>,
  files: Record<string, Uint8Array>,
) {
  return project.simulationFolders.map((folder, i) => {
    const { id, name, input } = folder;
    const config = readSimulationExperimentConfig(folder);
    const profile = config.ok ? config.config.environment.profileId : null;
    const compiled = compileNgspiceSourceSimulation(project, folder);
    const native = "native/" + (i + 1) + "/";
    const supported =
      compiled.ok &&
      !compiled.experiment && // The two-file pilot cannot carry v3 environment inputs.
      profile === "sky130-core-continuous-ngspice46-v1" &&
      input.dependencies.length === 1 &&
      input.dependencies[0]?.sha256 ===
        "0bf299f0e3e1616478203d370107865635fd08935bb1a9cf9db18efd31703100" &&
      compiled.entry === "run.cir" &&
      compiled.files.length === 2 &&
      compiled.files.some((f) => f.path === "circuit.spice") &&
      compiled.files.some(
        (f) =>
          f.path === "run.cir" &&
          // Pin the qualified OTA AC commands. Specs and comments stay verbatim in both files.
          pilotDeck(f.text),
      );
    if (supported)
      for (const file of compiled.files)
        files[native + file.path] = strToU8(file.text);
    return {
      id,
      name,
      profile,
      dependencies: input.dependencies,
      source: "project.icproj.json#/simulationFolders/" + i,
      entry: input.entry,
      native: supported ? native + "run.cir" : null,
      status: supported
        ? "requires local models and ngspice"
        : "unsupported native export",
    };
  });
}
function matchingEvidence(
  check: Snapshot["simulationCheck"],
  projectText: string,
  testbench: Snapshot["testbench"],
  tests: ReturnType<typeof packageTests>,
) {
  return check &&
    testbench &&
    check.projectDigest &&
    check.testbenchDigest &&
    (check.applicability === "equivalent" ||
      check.applicability === "reassessed" ||
      (check.projectDigest === sha256Hex(projectText) &&
        check.testbenchDigest === sha256Hex(testbench))) &&
    Array.isArray(check.folders) &&
    check.folders.length > 0 &&
    check.folders.every(
      (f) =>
        f &&
        Array.isArray(f.specs) &&
        tests.filter(
          (t) =>
            simulationCheckFolderName(t.name) === f.name &&
            (!check.folderId || t.id === check.folderId),
        ).length === 1,
    )
    ? {
        status: check.status,
        rule: check.rule,
        checkedAt: check.checkedAt,
        simulator: check.simulator,
        applicability: check.applicability,
        projectDigest: check.projectDigest,
        testbenchDigest: check.testbenchDigest,
        folderId: check.folderId,
        inputRevision: check.inputRevision,
        origin: check.origin ?? "hosted",
        folders: check.folders.map(
          ({ name, status, code, execution, simulator, profileId, specs }) => ({
            name,
            status,
            code,
            execution,
            simulator,
            profileId,
            specs,
          }),
        ),
      }
    : null;
}
