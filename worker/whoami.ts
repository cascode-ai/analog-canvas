import type { SessionUser } from "./auth-do";

/** What a credential is, for `whoami` (#2831): never the credential itself. */
export interface CredentialFacts {
  kind: "api" | "session";
  label: string | null;
  expiresAt: string | null;
}

/**
 * The `GET /api/auth/whoami` answer on either site: the account, the site's
 * origin and the credential's facts.
 */
export function whoamiAnswer(
  user: SessionUser,
  origin: string,
  credential: CredentialFacts,
) {
  return {
    account: {
      id: user.id,
      displayName: user.displayName,
      isOwner: user.isOwner === true,
    },
    origin,
    ...credential,
  };
}
