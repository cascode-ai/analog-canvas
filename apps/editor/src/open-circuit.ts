import { sha256Hex } from "@icm/derived";
import type { CircuitProject } from "@icm/model";

export const action = "Publish as Open Circuit";
export const cc0 = "https://creativecommons.org/publicdomain/zero/1.0/";
export const statement =
  "I have the right to dedicate the selected content to the public domain under CC0 1.0. By publishing, I do so irrevocably to the extent permitted by law. Anyone may reuse it, including commercially and for AI training, without attribution under CC0.";
export const withdrawal = "Taking a publication down cannot revoke CC0.";
export const citation = "Citation is appreciated, but not required under CC0.";

export function proposesGalleryTerms(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    [
      "mode",
      "rights",
      "receipt",
      "consent",
      "license",
      "publicationMode",
      "scopes",
      "affirm",
    ].some((key) => Object.hasOwn(body, key))
  );
}

export function preview(
  project: CircuitProject,
  share: boolean,
  fixing = false,
) {
  return [
    fixing
      ? "Only your drawing changes are dedicated. Original material and public details retain their terms. Check all sheets and drawn stimuli."
      : "All sheets, drawn stimuli, embedded definitions and public details. Only your rights are covered. Source files, models, attachments and third-party rights are excluded.",
    ...project.documents.map((sheet) =>
      [
        sheet.name,
        ...sheet.instances
          .filter((i) => /^[VI]/iu.test(i.reference ?? ""))
          .map(
            (i) =>
              i.reference + " " + JSON.stringify(i.netlist?.parameters ?? {}),
          ),
      ].join(" · "),
    ),
    share
      ? "Testbenches, Specs and simulation settings: " +
        project.simulationFolders
          .map((f) =>
            [
              f.name,
              ...f.input.files.map((file) => file.path),
              ...f.input.dependencies.map((dep) => dep.mountPath),
            ].join(" · "),
          )
          .join(", ")
      : "Testbench folders withheld.",
  ].join("\n");
}

export function dedicationFor(
  body: Record<string, unknown>,
  publisher: string,
  target: string,
  time = Date.now(),
) {
  const scope =
    typeof body.projectText === "string"
      ? [
          "drawing",
          "details",
          ...(body.publicSimulation === true ? ["testbenches"] : []),
        ]
      : ["details"];
  const request = JSON.stringify(
    { ...body, dedication: undefined },
    (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((k) => [k, value[k]]),
          )
        : value,
  );
  const terms = "open-circuit-v1";
  const digest = sha256Hex(
    JSON.stringify([terms, action, publisher, target, time, scope, request]),
  );
  return {
    terms,
    action,
    license: "CC0-1.0",
    publisher,
    target,
    time,
    scope,
    digest,
  };
}
export function publicationBody(
  body: Record<string, unknown>,
  publisher: string | undefined,
  target: string,
) {
  return JSON.stringify(
    publisher
      ? { ...body, dedication: dedicationFor(body, publisher, target) }
      : body,
  );
}
