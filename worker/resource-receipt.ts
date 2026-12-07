import type { ResourceRegion } from "./resource-replica";

type ReceivedResourceEvent = {
  origin: ResourceRegion;
  stream: string;
  epoch: string;
  sequence: number;
};

type ReceiptFlags = {
  duplicate?: true;
  noop?: true;
  superseded?: true;
};

export function resourceReceipt(
  { origin, stream, epoch, sequence }: ReceivedResourceEvent,
  digest: string,
  appliedThrough = sequence,
  flags?: ReceiptFlags,
): Response {
  return Response.json({
    sequence,
    appliedThrough,
    receipt: { origin, stream, epoch, sequence, digest },
    ...flags,
  });
}
