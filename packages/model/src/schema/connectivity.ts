import { z } from "zod";
import { parseSignalExpression } from "../signal-expression.js";

import { StableIdSchema } from "./common.js";
import { TerminalRefSchema } from "./instance.js";
import { ObjectDocumentStyleSchema } from "./presentation.js";
import { SourceSpanSchema } from "./source.js";

/**
 * How ordered members disagree with the signal expression naming them: a
 * bus Cell Pin's and a bus external terminal's alike. Paths are relative:
 * `expression`, then `members` and its entries.
 */
export function signalMemberIssues(
  expression: string,
  members: readonly { readonly id: string; readonly name: string }[],
): { path: (string | number)[]; message: string }[] {
  let names: readonly string[];
  try {
    names = parseSignalExpression(expression);
  } catch (error) {
    return [
      {
        path: ["expression"],
        message: `Signal expression is invalid: ${error instanceof Error ? error.message : "Invalid syntax"}`,
      },
    ];
  }
  const issues: { path: (string | number)[]; message: string }[] = [];
  if (names.length !== members.length)
    issues.push({
      path: ["members"],
      message: "Signal member count must match its expression width",
    });
  const ids = new Set<string>();
  members.forEach((member, index) => {
    if (member.name !== names[index])
      issues.push({
        path: ["members", index, "name"],
        message: "Signal member name and order must match its expression",
      });
    if (ids.has(member.id))
      issues.push({
        path: ["members", index, "id"],
        message: "Signal member identities must be unique",
      });
    ids.add(member.id);
  });
  return issues;
}

export const SignalDeclarationSchema = z
  .strictObject({
    expression: z.string().trim().min(1).max(256),
    members: z
      .array(
        z.strictObject({
          id: StableIdSchema,
          name: z.string().min(1).max(256),
          netId: StableIdSchema,
        }),
      )
      .min(1)
      .max(256),
  })
  .superRefine((signal, context) => {
    for (const issue of signalMemberIssues(signal.expression, signal.members))
      context.addIssue({ code: "custom", ...issue });
  });

/** Logical-Net electrical role shared by derived and Agent contracts. */
export const NetPowerDomainSchema = z.enum([
  "none",
  "vdd",
  "ground",
  "conflict",
]);
export const NetSchema = z.strictObject({
  id: StableIdSchema,
  terminals: z.array(TerminalRefSchema),
});

const ConnectivityNameClaimOwnerSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("net-label"),
    annotationId: StableIdSchema,
  }),
  z.strictObject({
    kind: z.literal("power-marker"),
    objectId: StableIdSchema,
  }),
  z.strictObject({
    /** Explicit SPICE `0`/`.global` semantics, not an inferred power name. */
    kind: z.literal("global-declaration"),
    sourceNetId: StableIdSchema,
  }),
  z.strictObject({ kind: z.literal("authored-global") }),
]);

/** Persisted typed naming and import provenance for one Base Net. */
export const ConnectivityEvidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    id: StableIdSchema,
    kind: z.literal("name-claim"),
    netId: StableIdSchema,
    name: z.string().trim().min(1).max(256),
    signal: SignalDeclarationSchema.optional(),
    owner: ConnectivityNameClaimOwnerSchema,
    scope: z.enum(["local", "global"]),
    /** Electrical classification carried by the marker, never inferred from its symbol. */
    powerDomain: z.enum(["vdd", "ground"]).optional(),
  }),
  z.strictObject({
    id: StableIdSchema,
    kind: z.literal("spice-source"),
    netId: StableIdSchema,
    sourceNetId: StableIdSchema,
    sourceRef: SourceSpanSchema.optional(),
  }),
  z.strictObject({
    id: StableIdSchema,
    /**
     * Source spelling retained for display/round-trip only. It never names or
     * joins a Logical Net; current electrical names require a visible owner,
     * a formal Cell Pin, or an explicit global declaration.
     */
    kind: z.literal("net-name-hint"),
    netId: StableIdSchema,
    sourceName: z.string().trim().min(1).max(256),
    origin: z.enum(["spice-import", "legacy-explicit-net-property"]),
  }),
]);

// NoConnect (Net connectivity rationale): explicit electrical declaration for an open Pin.
const NoConnectEndpointSchema = z.strictObject({
  kind: z.literal("terminal"),
  instanceId: StableIdSchema,
  pinName: z.string().min(1),
  memberId: StableIdSchema.optional(),
});
export const NoConnectSchema = z.strictObject({
  id: StableIdSchema,
  endpoint: NoConnectEndpointSchema,
  reason: z.string().optional(),
  /** The Document style this mark keeps from a copy's source drawing. */
  documentStyle: ObjectDocumentStyleSchema.optional(),
});

/**
 * Two drawn inductors of one Cell coupled as a mutual inductance (a SPICE
 * `K`), however far apart they are drawn. Each member names the pin of its
 * dotted end; `arrow: false` hides the curved arrow, which shows otherwise.
 */
const InductorCouplingMemberSchema = z.strictObject({
  instanceId: StableIdSchema,
  dotPin: z.string().min(1),
});
export const InductorCouplingSchema = z.strictObject({
  id: StableIdSchema,
  name: z.string().trim().min(1).max(64),
  members: z.tuple([
    InductorCouplingMemberSchema,
    InductorCouplingMemberSchema,
  ]),
  /** SPICE value text, as an instance parameter is. */
  k: z.string().trim().min(1).max(256),
  arrow: z.literal(false).optional(),
});
