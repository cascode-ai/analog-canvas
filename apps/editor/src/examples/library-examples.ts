import type { CircuitProject } from "@icm/model";
import { parseProject } from "@icm/project-protocol";

import { localhostExamplesEnabled } from "../gallery-source";

import commonSourceAmplifier from "./common-source-amplifier.icproj.json";
import currentMirrorLoadedDifferentialPair from "./current-mirror-loaded-differential-pair.icproj.json";
import fullyDifferentialTwoStageOpAmp from "./fully-differential-two-stage-op-amp.icproj.json";
import twoStageOpAmp from "./two-stage-op-amp.icproj.json";
import fiveTransistorOtaSky130 from "./five-transistor-ota-sky130.icproj.json";

export interface LibraryProjectExample {
  id: string;
  name: string;
  description: string;
  project: CircuitProject;
}

const parsedExamples = new WeakMap<object, CircuitProject>();

function bundledProject(source: object): CircuitProject {
  let project = parsedExamples.get(source);
  if (!project) {
    project = parseProject(JSON.stringify(source));
    parsedExamples.set(source, project);
  }
  return project;
}

/**
 * Curated, browser-bundled Projects shown in the left Library. Each asset is
 * parsed only when its preview or contents are requested. The fixture tests
 * validate every example; reading names for a closed panel does no project work.
 */
export const libraryProjectExamples: readonly LibraryProjectExample[] = [
  {
    id: "common-source-amplifier",
    name: "Common-Source Amplifier",
    description: "Small-signal NMOS gain stage",
    get project() {
      return bundledProject(commonSourceAmplifier);
    },
  },
  {
    id: "two-stage-op-amp",
    name: "Two-Stage Op Amp",
    description: "Miller-compensated amplifier",
    get project() {
      return bundledProject(twoStageOpAmp);
    },
  },
  {
    id: "current-mirror-loaded-differential-pair",
    name: "Current-Mirror-Loaded Differential Pair",
    description: "NMOS differential pair with PMOS active load",
    get project() {
      return bundledProject(currentMirrorLoadedDifferentialPair);
    },
  },
  {
    id: "fully-differential-two-stage-op-amp",
    name: "Fully Differential Two-Stage Op Amp",
    description: "Differential CMOS amplifier with capacitive loads",
    get project() {
      return bundledProject(fullyDifferentialTwoStageOpAmp);
    },
  },
  {
    id: "five-transistor-ota-sky130",
    name: "Five-Transistor OTA (Sky130)",
    description:
      "Full OP/DC/AC/TRAN/Noise lab with PULSE/SIN testbenches and five corners",
    get project() {
      return bundledProject(fiveTransistorOtaSky130);
    },
  },
];

/**
 * Whether an example opens by its address here: hosted sites keep to the
 * Gallery, except for one that carries experiments to run.
 */
export const libraryExampleOpens = (
  project: Pick<CircuitProject, "simulationFolders">,
  local = localhostExamplesEnabled(),
): boolean => local || project.simulationFolders.length > 0;

export function createLibraryExampleProject(
  exampleId: string,
): CircuitProject | null {
  const example = libraryProjectExamples.find(
    (candidate) => candidate.id === exampleId,
  );
  return example ? structuredClone(example.project) : null;
}
