// A writer has to understand the simulation choice before committing a publication.
// Older stores and regional peers reject these operation names without making a change.
const choiceOperations = [
  "submit",
  "replace-entry",
  "import-entry",
  "restore-version",
];
const suffix = "-with-simulation-choice";

export function publicationWireOperation(
  operation: string,
  body: Record<string, unknown>,
): string {
  if (
    operation === "replace-entry" &&
    typeof body.publicSimulation !== "boolean"
  )
    return operation;
  return choiceOperations.includes(operation) ? operation + suffix : operation;
}

export function publicationStoreOperation(operation: string): string {
  const canonical = operation.slice(0, -suffix.length);
  return operation.endsWith(suffix) && choiceOperations.includes(canonical)
    ? canonical
    : operation;
}

export const publicationPeerVersion = "/simulation-choice";
const peerVersionHeader = "x-canvas-simulation-choice";

export async function receivePublicationPeer(
  request: Request,
  path: string,
  route: (request: Request) => Promise<Response | null>,
): Promise<Response> {
  const response = (await route(
    new Request(new URL(path, request.url), request),
  ))!;
  const headers = new Headers(response.headers);
  headers.set(peerVersionHeader, "1");
  return new Response(response.body, { status: response.status, headers });
}

export async function fetchPublicationPeer(
  url: string,
  requiresChoice: boolean,
  init: RequestInit,
): Promise<Response> {
  const response = await fetch(
    requiresChoice ? url + publicationPeerVersion : url,
    init,
  );
  // A version-aware peer also acknowledges a genuine missing entry.
  if (
    requiresChoice &&
    response.status === 404 &&
    !response.headers.has(peerVersionHeader)
  )
    return Response.json({ error: "gallery-upgrading" }, { status: 503 });
  return response;
}
