import { MAX_PROJECT_NAME_LENGTH } from "@icm/model";

const SUFFIX = " (copy)";

/** What a Project's copy is called, within the name limit. */
export function projectCopyName(name: string): string {
  return `${name.slice(0, MAX_PROJECT_NAME_LENGTH - SUFFIX.length)}${SUFFIX}`;
}
