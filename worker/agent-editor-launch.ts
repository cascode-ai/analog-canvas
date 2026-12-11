import { agentSiteSessionId } from "@icm/agent-adapter";
import {
  BROWSER_LAUNCH_GRANT_PREFIX,
  BROWSER_LAUNCH_PATH,
  BROWSER_LAUNCH_RENEWAL_PATH,
  browserLaunchClock,
} from "@icm/agent-adapter/browser-launch";
import { AgentSessionScopeSchema } from "@icm/agent-adapter/session-scope";
import { AGENT_SESSION_RECOVERY_STORAGE_KEY } from "../apps/editor/src/agent/session-recovery-presence";
import type { AgentSessionRouterEnv } from "./agent-session-runtime";
import { bindAgentEdits, bindingHeaders } from "./agent-edit-statistics";
import {
  deviceLabel,
  deviceTrustDirectory,
  existingDeviceTrustDirectory,
  verifyLaunchDevice,
} from "./agent-device-trust";
import { accountLimitHeaders } from "./agent-session-limits";
import { sessionUserOf } from "./auth";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** JSON for an inline script: no markup or line separators survive. */
function scriptJson(value: unknown) {
  return JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/gu,
    (character) =>
      `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** The launch a form names, when its session and grant belong to this site. */
function namedLaunch(request: Request, form: URLSearchParams) {
  const origin = new URL(request.url).origin;
  const sessionId = form.get("sessionId") ?? "";
  const grant = form.get("grant") ?? "";
  const id = sessionId.slice(9);
  return UUID.test(id) &&
    sessionId === agentSiteSessionId(origin, id) &&
    grant.startsWith(BROWSER_LAUNCH_GRANT_PREFIX) &&
    UUID.test(grant.slice(BROWSER_LAUNCH_GRANT_PREFIX.length))
    ? { origin, sessionId, grant }
    : null;
}

/** A request the launch page itself sent, never another site's form. */
function fromLaunchPage(request: Request, origin: string) {
  return (
    request.headers.get("sec-fetch-mode") === "same-origin" &&
    request.headers.get("origin") === origin &&
    request.headers.get("sec-fetch-site") === "same-origin" &&
    !!request.headers
      .get("content-type")
      ?.startsWith("application/x-www-form-urlencoded")
  );
}

/** While open, the launch page keeps its unused grant alive (#2828). */
export async function renewEditorLaunch(
  request: Request,
  form: URLSearchParams,
  env: AgentSessionRouterEnv,
): Promise<Response> {
  const launch = namedLaunch(request, form);
  if (!launch) return new Response(null, { status: 400 });
  if (!fromLaunchPage(request, launch.origin))
    return new Response(null, { status: 403 });
  return env.AGENT_SESSION.getByName(launch.sessionId).fetch(
    "https://agent-session.internal/renew-editor-launch",
    { method: "POST", body: launch.grant },
  );
}

/** A loopback navigation shows the prompt; a same-origin approval uses the grant. */
export async function editorLaunchPage(
  request: Request,
  form: URLSearchParams,
  env: AgentSessionRouterEnv,
): Promise<Response> {
  const headers = new Headers({
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  const reject = (status: number) =>
    new Response("This Canvas launch is invalid or has already been used.", {
      status,
      headers,
    });
  const launch = namedLaunch(request, form);
  if (!launch) return reject(400);
  const { origin, sessionId, grant } = launch;

  const requestOrigin = request.headers.get("origin") ?? "";
  const mode = request.headers.get("sec-fetch-mode");
  const contentType = request.headers.get("content-type");
  const deviceKey = form.get("deviceKey") ?? "";
  const deviceProof = form.get("deviceProof") ?? "";
  const deviceName = deviceLabel(form.get("deviceName"));
  const hasDevice =
    /^[A-Za-z0-9_-]{43}$/u.test(deviceKey) &&
    /^[A-Za-z0-9_-]{86}$/u.test(deviceProof);
  if (fromLaunchPage(request, origin)) {
    const session = env.AGENT_SESSION.getByName(sessionId);
    const approval = form.get("approval") ?? "once";
    // The browser approving a launch binds its session.
    const binding = await bindAgentEdits(request, env, sessionId);
    if (approval === "once") {
      // Approved, a task counts against its approver's account (#2830).
      const approver = await sessionUserOf(request, env).catch(() => null);
      return session.fetch(
        "https://agent-session.internal/approve-editor-launch",
        {
          method: "POST",
          headers: bindingHeaders(
            binding,
            await accountLimitHeaders(approver?.id),
          ),
          body: grant,
        },
      );
    }
    if (!hasDevice || (approval !== "auto" && approval !== "trust"))
      return reject(400);
    const [directory, deviceId] = await Promise.all([
      deviceTrustDirectory(request, env),
      verifyLaunchDevice(origin, sessionId, grant, deviceKey, deviceProof),
    ]);
    if (!deviceId) return reject(403);
    if (!directory)
      return Response.json(
        { ok: false, reason: "signed-out" },
        { status: 403, headers },
      );
    let owningDirectory = directory.name;
    if (approval === "auto") {
      try {
        const existing = await existingDeviceTrustDirectory(
          directory.name,
          deviceId,
          env.AGENT_SESSION,
        );
        if (!existing) return reject(403);
        owningDirectory = existing;
      } catch {
        return reject(503);
      }
    }
    return session.fetch(
      "https://agent-session.internal/approve-editor-launch",
      {
        method: "POST",
        headers: bindingHeaders(binding, {
          "content-type": "application/json",
          ...(await accountLimitHeaders(directory.account)),
        }),
        body: JSON.stringify({
          grant,
          account: directory.account,
          device: {
            directory: owningDirectory,
            deviceId,
            action: approval,
            ...(deviceName ? { label: deviceName } : {}),
          },
        }),
      },
    );
  }
  if (
    !/^http:\/\/127\.0\.0\.1:\d{1,5}$/u.test(requestOrigin) ||
    mode !== "navigate" ||
    request.headers.get("sec-fetch-dest") !== "document" ||
    contentType !== "application/x-www-form-urlencoded"
  )
    return reject(403);

  const nonce = crypto.randomUUID();
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set(
    "content-security-policy",
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  );
  return new Response(
    `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect Agent to Analog Canvas</title>
<style nonce="${nonce}">
  :root { color-scheme: light; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #37352f; background: #f7f6f3; }
  * { box-sizing: border-box; }
  body { margin: 0; }
  header { display: flex; align-items: center; gap: 12px; padding: 16px 24px; background: #fff; border-bottom: 1px solid #e9e9e7; font-size: 14px; font-weight: 600; }
  header svg { width: 24px; height: 24px; }
  main { max-width: 560px; margin: 48px auto; padding: 28px; background: #fff; border: 1px solid #e9e9e7; border-radius: 12px; }
  h1 { margin: 0 0 12px; font-size: 24px; font-weight: 600; letter-spacing: -.4px; }
  p { font-size: 14px; line-height: 1.6; margin: 8px 0 16px; overflow-wrap: anywhere; }
  #account { color: #787774; }
  button, #signin a { min-height: 40px; padding: 8px 16px; font: inherit; font-size: 14px; font-weight: 500; border: 1px solid #dfdfde; border-radius: 6px; background: #fff; color: #37352f; cursor: pointer; }
  button { margin: 0 8px 8px 0; }
  #signin a { display: inline-block; margin: 0 8px 8px 0; line-height: 22px; text-decoration: none; }
  button:hover, #signin a:hover { background: #f1f1ef; }
  .primary { background: #2383e2; border-color: #2383e2; color: #fff; }
  .primary:hover { background: #1b6fc4; }
  button:focus-visible, #signin a:focus-visible { outline: 3px solid #2383e2; outline-offset: 3px; }
  button:disabled { opacity: .55; cursor: wait; }
  #status { margin: 20px 0 0; }
  #status:empty { display: none; }
  @media (max-width: 600px) { main { margin: 24px 16px; padding: 24px; } button { width: 100%; } }
</style>
<header><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M8 4v16M12 7v10M12 8h6V3M12 16h6v5M3 12h5" /></svg>Analog Canvas</header>
<main>
  <h1>Connect your Agent</h1>
  <p id="account" role="status">Checking your Canvas account…</p>
  <p>Allow the local Agent to work in a new Canvas tab through this site's Agent relay.
  It can edit and simulate circuits there and, with your signed-in account, publish to the Gallery and read and write your Cloud Projects.
  You can pause or disconnect from the editor's Agent panel.</p>
  ${
    hasDevice
      ? `<div id="remember" hidden><p>Remember <strong id="device">this device</strong> to open its future tasks without asking.
  They act as <strong id="trusted-account">your account</strong>: the Agent can edit, simulate, publish to the Gallery, and read and write your Cloud Projects.
  Stop trusting it at any time from the editor's Agent panel or Account settings.</p></div>
  <div id="signin" hidden><p>Sign in to Canvas to remember this device. Sign-in opens in a new tab; come back to this tab afterwards.</p>
  <p><a href="/api/auth/github/start?return=%2F" target="_blank" rel="noopener" data-provider="github">Sign in with GitHub</a>
  <a href="/api/auth/google/start?return=%2F" target="_blank" rel="noopener" data-provider="google">Sign in with Google</a></p></div>
  <button type="button" id="trust" class="primary" hidden>Allow and remember this device</button>`
      : ""
  }
  <button type="button" id="allow" class="primary">Allow this time</button>
  <p id="status" role="status"></p>
</main>
<script nonce="${nonce}">
  const button = document.getElementById("allow");
  const trust = document.getElementById("trust");
  const signin = document.getElementById("signin");
  const remember = document.getElementById("remember");
  const trustedAccount = document.getElementById("trusted-account");
  const status = document.getElementById("status");
  const account = document.getElementById("account");
  const newLaunch = "Ask the Agent to open a new Canvas task.";
  const allowInstead = "You can still allow access for this task.";
  const sessionScopes = new Set(${scriptJson(AgentSessionScopeSchema.options)});
  const launch = ${scriptJson({
    fields: {
      sessionId,
      grant,
      ...(hasDevice
        ? { deviceKey, deviceProof, ...(deviceName ? { deviceName } : {}) }
        : {}),
    },
    deviceName: deviceName ?? null,
    renewIntervalMs: browserLaunchClock(env.AGENT_LAUNCH_CLOCK_SCALE)
      .renewIntervalMs,
  })};
  if (launch.deviceName && trust)
    document.getElementById("device").textContent = launch.deviceName;
  const lapsed = "This request expired or was already used. Ask the Agent to open Canvas again.";
  // The grant stays valid while this page is open; closed, it lapses within minutes.
  let approved = false;
  const renewal = setInterval(async () => {
    const { response } = await requestJson(${scriptJson(BROWSER_LAUNCH_RENEWAL_PATH)}, {
      method: "POST",
      mode: "same-origin",
      referrerPolicy: "same-origin",
      body: new URLSearchParams({ sessionId: launch.fields.sessionId, grant: launch.fields.grant }),
    });
    if (response?.status !== 409 || approved) return;
    clearInterval(renewal);
    status.textContent = lapsed;
  }, launch.renewIntervalMs);
  async function requestJson(path, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let response;
    try {
      response = await fetch(path, { ...options, signal: controller.signal });
      // A refusal may name its reason; any other failure body reads as none.
      const body = response.ok ? await response.json() : await response.json().catch(() => null);
      return { response, body };
    } catch {
      return { response, timedOut: controller.signal.aborted };
    } finally {
      clearTimeout(timer);
    }
  }
  // Only a signed-in account can remember this device; an unreadable account keeps it offered.
  let signedOut = false;
  function offerTrust() {
    if (!trust) return;
    trust.hidden = signedOut;
    remember.hidden = signedOut;
    signin.hidden = !signedOut;
    // Remembering leads; allowing only this task stays beside it.
    button.textContent = signedOut ? "Allow this time" : "Only this time";
    button.classList.toggle("primary", signedOut);
  }
  let readingAccount = null;
  function readAccount() {
    readingAccount ??= requestJson("/api/auth/me", { cache: "no-store" })
      .then(({ response, body }) => {
        const name = body && body.user && body.user.displayName;
        signedOut = typeof name !== "string" &&
          ((response?.ok && body !== undefined) || response?.status === 401 || response?.status === 403);
        account.textContent = typeof name === "string" ? "Signed in to Canvas as " + name + "."
          : signedOut ? "Not signed in to Canvas." : "Canvas account status is unavailable.";
        if (trustedAccount) trustedAccount.textContent = typeof name === "string" ? name : "your account";
      })
      .catch(() => {
        signedOut = false;
        account.textContent = "Canvas account status is unavailable.";
      })
      .finally(() => {
        readingAccount = null;
        offerTrust();
      });
  }
  readAccount();
  // Sign-in finishes in another tab; coming back here reads the account again.
  function recheckAccount() {
    if (signedOut && document.visibilityState === "visible") readAccount();
  }
  addEventListener("focus", recheckAccount);
  document.addEventListener("visibilitychange", recheckAccount);
  if (signin)
    requestJson("/api/auth/providers", { cache: "no-store" }).then(({ body }) => {
      // A regional site signs in through its own login, as the editor does.
      if (body?.central !== true || body.loginUrl !== "/api/auth/regional/start") return;
      for (const link of signin.querySelectorAll("a[data-provider]"))
        link.href = body.loginUrl + "?" + new URLSearchParams({ provider: link.dataset.provider, return: "/" });
    });
  function storageProblem() {
    try {
      return sessionStorage.length === 0 ? null : "This tab already contains Canvas session data.";
    } catch {
      return "Canvas could not access browser storage in this tab. Check your browser settings.";
    }
  }
  async function approve(approval) {
    const problem = storageProblem();
    if (problem) {
      status.textContent = problem + " " + newLaunch;
      return false;
    }
    const automatic = approval === "auto";
    status.textContent = automatic ? "Checking device trust…" : "Requesting Agent access…";
    const { response, body, timedOut } = await requestJson(${scriptJson(BROWSER_LAUNCH_PATH)}, {
      method: "POST",
      mode: "same-origin",
      referrerPolicy: "same-origin",
      body: new URLSearchParams({ ...launch.fields, approval }),
    });
    if (!response?.ok) {
      const reason = body?.reason;
      if (body?.error?.code === "AGENT_SESSION_LIMIT" && typeof body.error.message === "string")
        status.textContent = body.error.message;
      else if (automatic && response?.status === 403) status.textContent = "";
      else if (reason === "signed-out") {
        // The sign-in links take Trust's place and say why.
        status.textContent = "";
        signedOut = true;
        offerTrust();
        signin?.querySelector("a").focus();
      } else if (reason === "device-limit")
        status.textContent = "This account already has the maximum number of trusted devices. To trust this one, revoke a device in Account › Settings › Agent access. " + allowInstead;
      else if (reason === "task-limit")
        status.textContent = "This device already has the maximum number of active Canvas tasks. Disconnect some of its Canvas tasks, or wait: task leases end within an hour. " + allowInstead;
      else if (response?.status === 409)
        status.textContent = lapsed;
      else if (approval === "trust" && response?.status === 403)
        status.textContent = "Canvas could not verify this device for this account. " + allowInstead;
      else if (approval !== "once" && response?.status === 503)
        status.textContent = "Device trust is unavailable at the moment. Try again. " + allowInstead;
      else if (response)
        status.textContent = "Canvas could not approve this request. " + newLaunch;
      else
        status.textContent = (timedOut ? "The approval request timed out. " : "The approval request failed. ") + newLaunch;
      return false;
    }
    try {
      // The editor reads a v1 AgentSessionRecoveryRecord in the same tab.
      if (body?.version !== 1 || body.sessionId !== launch.fields.sessionId ||
          ![body.editorSecret, body.projectId, body.projectSessionId].every((value) => typeof value === "string" && value.length > 0) ||
          !Array.isArray(body.scopes) || !body.scopes.every((scope) => sessionScopes.has(scope)) ||
          !Number.isFinite(body.expiresAt))
        throw new Error("Invalid approval response");
      if (sessionStorage.length !== 0) throw new Error("Tab storage changed during approval");
      sessionStorage.setItem(${scriptJson(AGENT_SESSION_RECOVERY_STORAGE_KEY)}, JSON.stringify(body));
      approved = true;
      clearInterval(renewal);
      status.textContent = "Agent access approved. Opening Canvas…";
      location.replace("/editor");
      return true;
    } catch {
      status.textContent = "This tab could not open the editor after the approval response. " + newLaunch;
      return false;
    }
  }
  async function attempt(approval) {
    button.disabled = true;
    if (trust) trust.disabled = true;
    let opening = false;
    try {
      opening = await approve(approval);
    } catch {
      status.textContent = "The browser could not complete approval. " + newLaunch;
    } finally {
      if (!opening) {
        button.disabled = false;
        if (trust) trust.disabled = false;
      }
    }
  }
  button.addEventListener("click", (event) => {
    if (event.isTrusted && !button.disabled) void attempt("once");
  });
  if (trust) {
    trust.addEventListener("click", (event) => {
      if (event.isTrusted && !trust.disabled) void attempt("trust");
    });
    void attempt("auto");
  }
</script>
</html>`,
    { headers },
  );
}
