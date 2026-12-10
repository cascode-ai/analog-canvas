export type EncodePublishedBody = (
  request: Request,
  text: string,
  init: ResponseInit,
) => Response;

/** Negotiate encoding only after the route has authorized and scoped its summary. */
export function publicSummaryResponse(
  request: Request,
  value: unknown,
  encode?: EncodePublishedBody,
  metadata?: Record<string, string>,
) {
  const headers = {
    ...metadata,
    "content-type": "application/json",
    "cache-control": "no-store",
  };
  return encode
    ? encode(request, JSON.stringify(value), { headers })
    : Response.json(value, { headers });
}
