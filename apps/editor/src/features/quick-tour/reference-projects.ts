// Reference designs open in the editor from /editor?reference=<id> as an
// unsaved copy. Only these bundled Projects can open this way.
import { parseProject } from "@icm/project-protocol";
import ota from "./projects/5t-1pf.icproj.json?url";
import miller from "./projects/miller-1pf.icproj.json?url";

const referenceProjects = new Map<string, string>([
  ["5t-ota", ota],
  ["miller-ota", miller],
]);
export type ReferenceDesign = "5t-ota" | "miller-ota";
export const referenceLink = (id: ReferenceDesign) => "/editor?reference=" + id;

/** The bundled reference Project for an id, refused for any other id. */
export async function loadReferenceProject(id: string) {
  const url = referenceProjects.get(id);
  if (!url) throw new Error("Unknown reference design link");
  const response = await fetch(url);
  if (!response.ok) throw new Error("Reference design could not load");
  return parseProject(await response.text());
}
