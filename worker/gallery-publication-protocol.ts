// Require a writer that understands the simulation choice before committing
// a publication. An older store refuses the versioned operation atomically.
const choiceOperations = [
  "submit",
  "replace-entry",
  "import-entry",
  "restore-version",
];
const suffix = "-with-simulation-choice";
export const CHECKED_REVIEW_SUBMIT = "review-submit-with-drawing-check";

export function publicationWireOperation(operation: string): string {
  return choiceOperations.includes(operation) ? operation + suffix : operation;
}

export function publicationStoreOperation(operation: string): string {
  const canonical = operation.slice(0, -suffix.length);
  return operation.endsWith(suffix) && choiceOperations.includes(canonical)
    ? canonical
    : operation;
}

export function publicationPeerCommand<T>(wire: unknown): {
  command: T | null;
  versioned: boolean;
} {
  if (wire && typeof wire === "object" && "simulationPublication" in wire)
    return { command: wire.simulationPublication as T | null, versioned: true };
  return { command: wire as T | null, versioned: false };
}

export async function fetchPublicationPeer(
  url: string,
  command: unknown,
  requiresChoice: boolean,
  init: RequestInit,
): Promise<Response> {
  // Both entrances allow these exact POST endpoints. An older peer rejects the
  // envelope as an invalid command before authorization or mutation.
  const response = await fetch(url, {
    ...init,
    body: JSON.stringify(
      requiresChoice ? { simulationPublication: command } : command,
    ),
  });
  if (
    requiresChoice &&
    response.status === 400 &&
    (
      await response
        .clone()
        .json()
        .catch(() => null)
    )?.error === "invalid-command"
  )
    return Response.json({ error: "gallery-upgrading" }, { status: 503 });
  return response;
}
