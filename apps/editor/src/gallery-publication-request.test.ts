import { expect, it, vi } from "vitest";
import {
  ACCOUNT_CHANGED_EVENT,
  cacheSessionUser,
  fetchSessionUser,
} from "./components/account";
import { galleryPublicationRequest } from "./gallery-publication-request";

it("binds simultaneous clicks to the same prepared publication", async () => {
  const keys: string[] = [];
  const server: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/intent")) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return Response.json({ key: "cn_" + crypto.randomUUID() });
    }
    keys.push(new Headers(init?.headers).get("idempotency-key")!);
    return Response.json({ id: "first" });
  };
  const post = () =>
    galleryPublicationRequest(
      "/api/gallery/submissions",
      { method: "POST", body: "{}" },
      server,
      { accountId: "actor" },
    );
  const [one, two] = await Promise.all([post(), post()]);
  expect(await one.json()).toEqual({ id: "first" });
  expect(await two.json()).toEqual({ id: "first" });
  expect(new Set(keys).size).toBe(1);
});

const account = (id: string) => ({
  id,
  displayName: id,
  email: null,
  provider: "google" as const,
  role: "user" as const,
  isAdmin: false,
});

it.each([
  ["signed out", 401, { error: "unauthorized" }, null],
  [
    "signed in as another account",
    409,
    { error: "account-changed" },
    account("b"),
  ],
])(
  "reads the session again for the whole page when refused: %s",
  async (_, status, refusal, now) => {
    const announced = vi.fn();
    vi.stubGlobal("window", { dispatchEvent: announced });
    const server: typeof fetch = async (input) =>
      String(input) === "/api/auth/me"
        ? Response.json({ user: now })
        : String(input).endsWith("/intent") && status !== 401
          ? Response.json({ key: "k" })
          : Response.json(refusal, { status });
    cacheSessionUser(server, account("a"));
    const response = await galleryPublicationRequest(
      "/api/gallery/submissions",
      { method: "POST", body: JSON.stringify({ status }) },
      server,
    );
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(refusal);
    expect(await fetchSessionUser(server)).toEqual(now);
    expect(announced).toHaveBeenCalledOnce();
    expect(announced.mock.calls[0]![0].type).toBe(ACCOUNT_CHANGED_EVENT);
    vi.unstubAllGlobals();
  },
);
