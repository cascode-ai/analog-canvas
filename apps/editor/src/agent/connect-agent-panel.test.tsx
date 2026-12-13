// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import mcpDistribution from "../../../../config/agent-mcp-distribution.json";

import {
  AgentPropertiesSection,
  ConnectAgentPanel,
  agentConnectionInstructions,
  type AgentConnectionStatus,
} from "./connect-agent-panel";

function baseProps(
  overrides: Partial<Parameters<typeof ConnectAgentPanel>[0]>,
) {
  return {
    open: true,
    status: "idle" as AgentConnectionStatus,
    claimCode: null,
    claimExpiresAt: null,
    scopes: [],
    expiresAt: null,
    error: null,
    now: 0,
    onPause: vi.fn(),
    onResume: vi.fn(),
    onReconnect: vi.fn(),
    onNewConnection: vi.fn(),
    onRevoke: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/** Declare a minimum adapter release, as the deployment's release config does. */
function withMinimumAdapter(minimumVersion: string, run: () => void) {
  const declaration = mcpDistribution as { minimumVersion?: string };
  declaration.minimumVersion = minimumVersion;
  try {
    run();
  } finally {
    delete declaration.minimumVersion;
  }
}

// The dialog and expanded Properties share the hand-off and session controls.
// Secrets remain props-only and are never persisted here.

describe("ConnectAgentPanel", () => {
  it("serializes claims without evaluating replacement tokens", () => {
    const claimCode = 'quote" newline\n {{origin}} $&';
    const instructions = agentConnectionInstructions(
      "https://editor.example",
      claimCode,
    );
    const claimLine = instructions
      .split("\n")
      .find((line) => line.startsWith("Claim: "))!;
    expect(JSON.parse(claimLine.slice(7))).toEqual({ claimCode });
    expect(instructions).toContain("https://editor.example/api/agent/kit");
  });
  it("authorizes the isolated CLI only before sending a Claim and keeps a no-install path", () => {
    const message = agentConnectionInstructions(
      "https://editor.example",
      "one-use",
    );
    expect(message).toContain("MCP-only excludes both");
    expect(message).toMatch(
      /Before sending the Claim.*verified same-package CLI.*raw HTTP/,
    );
    expect(message).toContain("ANALOG_CANVAS_MCP_CONNECTOR");
    expect(message).toContain("ANALOG_CANVAS_TASK_DIR");
    expect(message).toContain("secure HTTPS POST");
    expect(message).toContain("same redeemer within 2 minutes");
    expect(message).toContain("taskRef");
  });

  it("keeps the handoff compact, without editing advice or a bearer token", () => {
    const instructions = agentConnectionInstructions(
      "https://editor.example",
      "claim-once",
    );
    expect(instructions).not.toMatch(/symbol IDs|pin names|raw API requests/u);
    expect(instructions).not.toMatch(/Bearer [A-Za-z0-9_-]{20,}/u);
    expect(instructions.length).toBeLessThan(1_600);
  });

  it("shows the paired adapter's release once an Agent is paired (#1844)", () => {
    const render = (
      status: AgentConnectionStatus,
      adapterVersion: string | null,
    ) =>
      renderToStaticMarkup(
        <ConnectAgentPanel {...baseProps({ status, adapterVersion })} />,
      );
    for (const status of ["connected", "paused", "reconnecting"] as const)
      expect(render(status, "0.17.83")).toContain("Agent adapter 0.17.83");
    // Nothing paired, or a release the adapter did not name.
    for (const status of ["waiting-for-agent", "revoked"] as const)
      expect(render(status, "0.17.83")).not.toContain("agent-adapter-version");
    expect(render("connected", null)).not.toContain("agent-adapter-version");
  });
  it("says whether the adapter is current, behind or must be updated (#2812)", () => {
    const release = mcpDistribution.version;
    const render = (props: Partial<Parameters<typeof ConnectAgentPanel>[0]>) =>
      renderToStaticMarkup(
        <ConnectAgentPanel {...baseProps({ status: "connected", ...props })} />,
      );
    const current = render({ adapterVersion: release });
    expect(current).toContain(`Agent adapter ${release}`);
    expect(current).not.toContain("available");
    expect(current).not.toContain("Copy update message");

    const behind = render({ adapterVersion: "0.17.100" });
    expect(behind).toContain(
      `Agent adapter 0.17.100. Version ${release} is available.`,
    );
    expect(behind).toContain("Copy update message");

    withMinimumAdapter("0.17.120", () => {
      const required = render({ adapterVersion: "0.17.100" });
      expect(required).toContain(
        "Agent adapter 0.17.100 must be updated to 0.17.120 or later.",
      );
      expect(required).toContain("Copy update message");
      expect(render({ adapterVersion: "0.17.120" })).toContain(
        `Version ${release} is available.`,
      );
    });

    // The relay refused an adapter before it paired: the waiting panel says so.
    const refused = render({
      status: "waiting-for-agent",
      claimCode: "C1",
      claimExpiresAt: 60_000,
      adapterRefusal: { version: "0.17.90", required: "0.17.120" },
    });
    expect(refused).toContain(
      "Agent adapter 0.17.90 must be updated to 0.17.120 or later.",
    );
    expect(refused).toContain("Copy update message");
  });

  it("shows the paired process and a repair step for a quarantined adapter", () => {
    const installation = {
      processId: crypto.randomUUID(),
      auto: "off" as const,
      installed: "0.17.142",
      failed: "0.17.142",
      next: "0.17.141",
    };
    const html = renderToStaticMarkup(
      <ConnectAgentPanel
        {...baseProps({
          status: "paused",
          adapterVersion: "0.17.141",
          adapterInstallation: installation,
        })}
      />,
    );
    expect(html).toContain(installation.processId);
    expect(html).toContain("Automatic updates off");
    expect(html).toContain("Installed 0.17.142");
    expect(html).toContain("Next launch 0.17.141");
    expect(html).toContain("Failed 0.17.142");
    expect(html).toContain("Reinstall");
    expect(html).not.toContain("is downloaded");
  });
  it("says a downloaded release starts with the next Agent conversation (#2814)", () => {
    const render = (props: Partial<Parameters<typeof ConnectAgentPanel>[0]>) =>
      renderToStaticMarkup(
        <ConnectAgentPanel {...baseProps({ status: "connected", ...props })} />,
      );
    const downloaded = render({
      adapterVersion: "0.17.100",
      adapterStaged: "0.17.101",
    });
    expect(downloaded).toContain(
      "Agent adapter 0.17.100. Version 0.17.101 is downloaded; new Agent conversations start it.",
    );
    // Nothing for the person to do or copy.
    expect(downloaded).not.toContain("Copy update message");
    // Below the minimum, the running release still must be updated.
    withMinimumAdapter("0.17.120", () =>
      expect(
        render({ adapterVersion: "0.17.100", adapterStaged: "0.17.101" }),
      ).toContain("must be updated to 0.17.120 or later."),
    );
  });

  it("copies an update message naming only this origin and its manifest (#2812)", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () =>
      root.render(
        <ConnectAgentPanel
          {...baseProps({ status: "connected", adapterVersion: "0.17.100" })}
        />,
      ),
    );
    const copy = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Copy update message",
    )!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledOnce();
    const message = writeText.mock.calls[0]![0];
    const origin = window.location.origin;
    const manifestUrl = `${origin}/api/agent/mcp-manifest.json`;
    expect(message).toContain(`for ${origin}.`);
    expect(message).toContain(manifestUrl);
    // No Claim, Kit or other address: only the two placeholders are filled.
    expect(message).not.toMatch(/Claim:|claimCode|\/api\/agent\/kit/u);
    expect(
      [...message.matchAll(/https?:\/\/\S+/gu)].map(([url]) =>
        url.replace(/[.,]$/u, ""),
      ),
    ).toEqual([origin, manifestUrl]);
    expect(host.textContent).toContain("Copied");
    await act(async () => root.unmount());
  });

  it("offers resume instead of pause while paused", () => {
    const markup = renderToStaticMarkup(
      <ConnectAgentPanel
        {...baseProps({ status: "paused", claimCode: "C1" })}
      />,
    );
    expect(markup).toContain('data-testid="agent-resume"');
    expect(markup).not.toContain('data-testid="agent-pause"');
  });

  it("offers explicit recovery while the relay is reconnecting or offline", () => {
    for (const status of ["reconnecting", "offline"] as const) {
      const markup = renderToStaticMarkup(
        <ConnectAgentPanel {...baseProps({ status })} />,
      );
      expect(markup).toContain('data-testid="agent-reconnect"');
      expect(markup).toContain('data-testid="agent-revoke"');
    }
  });

  it("offers a replacement connection while connected", () => {
    const markup = renderToStaticMarkup(
      <ConnectAgentPanel
        {...baseProps({
          status: "connected",
          claimCode: "still-valid-claim",
          claimExpiresAt: 30_000,
          expiresAt: 60_000,
        })}
      />,
    );
    expect(markup).toContain('data-testid="agent-new-connection"');
    expect(markup).toContain("New connection");
    expect(markup).toContain("still-valid-claim");
  });

  it("offers a new connection in a terminal revoked state", () => {
    const markup = renderToStaticMarkup(
      <ConnectAgentPanel
        {...baseProps({
          status: "revoked",
          claimCode: null,
        })}
      />,
    );
    expect(markup).toContain("Disconnected");
    expect(markup).not.toContain('data-testid="agent-claim"');
    expect(markup).not.toContain('data-testid="agent-revoke"');
    expect(markup).toContain('data-testid="agent-new-connection"');
  });

  it("keeps active connection management inside Properties", () => {
    const markup = renderToStaticMarkup(
      <AgentPropertiesSection
        status="connected"
        claimCode={null}
        claimExpiresAt={null}
        scopes={["circuit.snapshot", "circuit.render"]}
        expiresAt={8 * 60 * 60 * 1_000}
        error={null}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onReconnect={vi.fn()}
        onNewConnection={vi.fn()}
        onRevoke={vi.fn()}
        expanded={false}
        onToggleDetails={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(markup).toContain('data-testid="agent-properties"');
    expect(markup).toContain("Connected");
    expect(markup).toContain("Manage");
    expect(markup).toContain('data-testid="agent-pause"');
    expect(markup).not.toContain('data-testid="agent-revoke"');
  });

  it("does not expose an expired claim code", () => {
    const markup = renderToStaticMarkup(
      <ConnectAgentPanel
        {...baseProps({
          status: "waiting-for-agent",
          claimCode: "expired-claim",
          claimExpiresAt: 1,
          expiresAt: 60_000,
          now: 2,
        })}
      />,
    );
    expect(markup).toContain('data-testid="agent-claim-expired"');
    expect(markup).not.toContain('data-testid="agent-claim-code"');
    expect(markup).toContain("Connection message expired.");
    expect(markup).toContain('data-testid="agent-new-connection"');
    expect(markup).not.toContain('data-testid="agent-copy-instructions"');
  });
  it("names a trusted task and offers to stop trusting its device", () => {
    const trusted = { trustedDevice: true, onUntrustDevice: vi.fn() };
    const dialog = renderToStaticMarkup(
      <ConnectAgentPanel {...baseProps({ status: "connected", ...trusted })} />,
    );
    expect(dialog).toContain("Connected · Trusted device");
    expect(dialog).toContain('data-testid="agent-untrust-device"');
    expect(dialog).toContain("Stop trusting this device");
    // Collapsed Properties show the state; the action waits under Manage.
    const properties = (expanded: boolean) =>
      renderToStaticMarkup(
        <AgentPropertiesSection
          {...baseProps({ status: "connected", ...trusted })}
          expanded={expanded}
          onToggleDetails={vi.fn()}
          onDismiss={vi.fn()}
        />,
      );
    expect(properties(false)).toContain("Connected · Trusted device");
    expect(properties(false)).not.toContain("agent-untrust-device");
    expect(properties(true)).toContain('data-testid="agent-untrust-device"');
    // An ended task, or one approved once, has no device trust to stop.
    const ended = renderToStaticMarkup(
      <ConnectAgentPanel {...baseProps({ status: "expired", ...trusted })} />,
    );
    expect(ended).not.toContain("Trusted device");
    expect(ended).not.toContain("agent-untrust-device");
    expect(
      renderToStaticMarkup(
        <ConnectAgentPanel {...baseProps({ status: "connected" })} />,
      ),
    ).not.toContain("Trusted device");
  });
});
