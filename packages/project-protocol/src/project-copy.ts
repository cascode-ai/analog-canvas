import { ProjectWriteNameSchema, type CircuitProject } from "@icm/model";
import { parseProject } from "./load.js";
import { serializeCompactProject } from "./save.js";

/** Copy through the canonical protocol so every persisted field travels together.
 * Storage, publication and recovery bindings live outside the Project. */
export function createIndependentProject(
  project: CircuitProject,
  id: string,
  name = project.name,
): CircuitProject {
  const validatedName = ProjectWriteNameSchema.parse(name);
  const copy = parseProject(serializeCompactProject(project));
  copy.id = id;
  copy.name = validatedName;
  return copy;
}
