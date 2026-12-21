import { agentPeerTarget } from "../../../worker/agent-regional-routing.ts";
import { gallerySourceOfEntryId } from "../../../worker/gallery-sources.ts";
import { REGIONAL_ACTION_TIMEOUT_MS } from "../../../worker/regional-action-budget.ts";
import { collectRegionalGarbage } from "./memory.mjs";
import {
  isRegionalAuthorityBrowserRoute,
  REGIONAL_SESSION_PEER_PATH,
} from "../../../worker/regional-auth-contract.ts";

// Review verifies the selected drawing at its publication origin before writing.
function isDrawingStatus({ pathname, search }) {
  const id = /^\?id=([A-Za-z0-9_-]{3,64})$/.exec(search)?.[1];
  if (!id) return false;
  const stream = gallerySourceOfEntryId(id)?.key ?? "gallery";
  return pathname === "/api/resource-sync/" + stream + "/status";
}

export default {
  async fetch(request, env) {
    collectRegionalGarbage();
    try {
      const destination = new URL(request.url);
      const peer = new URL(env.PEER_ORIGIN);
      const identity = new URL(env.IDENTITY_URL);
      const agentPeer =
        destination.origin === peer.origin &&
        agentPeerTarget(destination.pathname) !== null;
      const browserAuth =
        destination.origin === identity.origin &&
        isRegionalAuthorityBrowserRoute(request.method, destination.pathname);
      const resourceCatchup =
        destination.origin === peer.origin &&
        request.method === "GET" &&
        /^\/api\/resource-sync\/(?:components|(?:gallery|analoggenie|circuitthink|amsnet|analogretriever|image2net)(?:-interactions|-opens|-activity)?)\/(?:changes|status)$/.test(
          destination.pathname,
        ) &&
        (destination.pathname.endsWith("/status")
          ? !destination.search || isDrawingStatus(destination)
          : /^\?after=\d+$/.test(destination.search));
      const datasetLocation =
        destination.origin === peer.origin &&
        request.method === "GET" &&
        /^\/api\/resource-sync\/((analoggenie|circuitthink|amsnet|analogretriever|image2net)|(gallery|analoggenie|circuitthink|amsnet|analogretriever|image2net)-interactions)\/location$/.test(
          destination.pathname,
        ) &&
        /^\?id=[A-Za-z0-9_-]{3,64}$/.test(destination.search);
      const savedGalleryCard =
        destination.origin === peer.origin &&
        request.method === "GET" &&
        destination.pathname === "/api/resource-actions/card-summary" &&
        /^\?entryId=[A-Za-z0-9_-]{3,64}&digest=[a-f0-9]{64}$/.test(
          destination.search,
        );
      const allowed = new Set([
        `POST ${new URL(REGIONAL_SESSION_PEER_PATH, peer)}`,
        `POST ${new URL("/api/analytics-sync/seed", peer)}`,
        `POST ${new URL("/api/analytics-sync/receive", peer)}`,
        `GET ${new URL("/api/analytics-sync/summary", peer)}`,
        `GET ${new URL("/api/project-sync/status", peer)}`,
        `POST ${new URL("/api/project-sync/events", peer)}`,
        `POST ${new URL("/api/project-sync/quota", peer)}`,
        `POST ${new URL("/api/project-sync/pull", peer)}`,
        `POST ${identity}`,
        `POST ${new URL("/api/auth/regional/exchange", identity)}`,
        `POST ${new URL("/api/auth/regional/renew", identity)}`,
        `POST ${new URL("/api/auth/regional/revoke", identity)}`,
        `POST ${new URL("/api/auth/regional/deletions", identity)}`,
        `POST ${new URL("/api/auth/regional/account", identity)}`,
        `POST ${new URL("/api/auth/regional/owner-token", identity)}`,
        `POST ${new URL("/api/auth/regional/device-token", identity)}`,
        `POST ${new URL("/api/auth/regional/security", identity)}`,
        `POST ${new URL("/api/auth/regional/providers", identity)}`,
        `POST ${new URL("/api/auth/regional/action-authorize", identity)}`,
        `POST ${new URL("/api/auth/regional/owner-action-authorize", identity)}`,
        `POST ${new URL("/api/auth/regional/action-verify", identity)}`,
        `POST ${new URL("/api/auth/regional/bylines", identity)}`,
        ...[
          "lifecycle",
          "component",
          "review-resolution",
          "like",
          "publication",
          "submission",
          "board",
          "maintenance",
          "topology-job",
          "card-summary",
        ].map(
          (action) =>
            `POST ${new URL("/api/resource-actions/" + action, peer)}`,
        ),
      ]);
      if (
        peer.protocol !== "https:" ||
        identity.protocol !== "https:" ||
        (!agentPeer &&
          !browserAuth &&
          !resourceCatchup &&
          !datasetLocation &&
          !savedGalleryCard &&
          !allowed.has(`${request.method} ${request.url}`))
      )
        return new Response("Regional destination refused", { status: 403 });
      const headers = new Headers(request.headers);
      if (!headers.has("user-agent"))
        headers.set(
          "user-agent",
          "Analog-Canvas-Regional/1 (+https://analog-canvas.tokenzhang.com)",
        );
      // The session forwarder bounds opening the response; an established
      // WebSocket/SSE must not inherit the ordinary 15-second HTTP deadline.
      if (agentPeer)
        return fetch(new Request(request, { headers, redirect: "manual" }));
      const response = await fetch(
        new Request(request, {
          headers,
          redirect: "manual",
          signal: AbortSignal.timeout(
            (destination.origin === peer.origin &&
              destination.pathname.startsWith("/api/resource-actions/")) ||
              datasetLocation ||
              resourceCatchup ||
              savedGalleryCard ||
              (destination.origin === peer.origin &&
                [
                  "/api/project-sync/status",
                  "/api/project-sync/pull",
                  "/api/project-sync/events",
                ].includes(destination.pathname))
              ? REGIONAL_ACTION_TIMEOUT_MS
              : 15000,
          ),
        }),
      );
      return !browserAuth && response.status >= 300 && response.status < 400
        ? new Response("Regional redirect refused", { status: 502 })
        : response;
    } catch {
      return new Response("Regional service unavailable", { status: 502 });
    }
  },
};
