import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startMcp } from "./mcp-stdio-fixture.js";
import { placedInstance } from "./canvas-fixtures.js";
import {
  exampleProject,
  openEditor,
  openProject,
  showNetlistPanel,
} from "./editor-fixtures.js";

// Playwright's separate failure ARIA snapshot also contains the live Claim.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
// Credentials stay out of failure artifacts, including deployed acceptance runs.
test.use({ trace: "off", screenshot: "off" });

test.describe("first connection handoff", () => {
  test("an unloaded host follows the copied CLI handoff, then resumes only that connector", async ({
    page,
  }) => {
    await openEditor(page);
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByTestId("open-agent").click();
    await page.getByTestId("agent-copy-instructions").click();
    await expect(
      page.getByTestId("agent-copy-instructions"),
    ).toHaveAccessibleName("Connection setup copied");
    const handoff = await page.evaluate(() => navigator.clipboard.readText());
    const origin = /^Connect to Analog Canvas at (.+)\.$/mu.exec(handoff)?.[1];
    expect(origin).toBe(new URL(page.url()).origin);
    expect(handoff.includes("verified same-package CLI")).toBe(true);
    const template = /--http batch with (\{.+\}) on stdin/u.exec(handoff)?.[1];
    if (!template?.includes("<Claim JSON>"))
      throw new Error("Missing CLI handoff");
    const connectLine = (claim?: string) =>
      template.replace("<Claim JSON>", () => claim ?? "{}");
    const directory = await mkdtemp(join(tmpdir(), "icm-first-cli-"));
    const task = join(directory, "task");
    const env = {
      ...process.env,
      ANALOG_CANVAS_API_URL: origin,
      ANALOG_CANVAS_TASK_DIR: task,
      ANALOG_CANVAS_MCP_CONNECTOR: join(directory, "pairing.json"),
    };
    // The host supplies its verified bundle. Each process reads only stdin.
    async function batch(claim?: string) {
      const child = spawn(
        process.execPath,
        [
          resolve(
            process.env.ICM_E2E_MCP_BUNDLE ?? "apps/mcp-server/dist/main.js",
          ),
          "--http",
          "batch",
        ],
        {
          cwd: directory,
          env,
          windowsHide: true,
          stdio: ["pipe", "pipe", "ignore"],
        },
      );
      const output = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      const call = async (input: string) => {
        child.stdin.write(input + "\n");
        const line = await output.next();
        if (line.done) throw new Error("CLI ended before the next result");
        return JSON.parse(JSON.parse(line.value).content[0].text);
      };
      try {
        const status = await call(
          JSON.stringify({
            tool: "connection_status",
            args: { refresh: false },
          }),
        );
        expect(status.runtime.apiOrigin).toBe(origin);
        const connection = await call(connectLine(claim));
        expect(connection).toMatchObject({
          ok: true,
          mode: claim ? "claimed" : "resumed",
          site: { apiOrigin: origin },
          projectRead: "ready",
          access: { scopes: expect.arrayContaining(["circuit.snapshot"]) },
          context: {
            workspaceId: expect.any(String),
            projectId: expect.any(String),
            documentId: "document-main",
            revision: 0,
          },
        });
        if (!claim)
          expect(
            await call(JSON.stringify({ tool: "disconnect" })),
          ).toMatchObject({
            state: "revoked",
            ended: "pairing",
            connector: "forgotten",
          });
        return connection.context;
      } finally {
        child.stdin.end();
        if (child.exitCode === null)
          await new Promise<void>((done) => child.once("exit", () => done()));
      }
    }
    try {
      const claim = /^Claim: (.+)$/mu.exec(handoff)?.[1];
      expect(Boolean(claim)).toBe(true);
      const first = await batch(claim);
      expect(await batch()).toEqual(first);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  for (const transport of ["MCP", "raw HTTP"] as const) {
    test(`${transport} pairs from one handoff, reads the circuit, edits and shares undo`, async ({
      page,
      request,
      baseURL,
    }) => {
      await openEditor(page);
      await page.getByTestId("open-agent").click();
      const panel = page.getByTestId("connect-agent-panel");
      await expect(
        panel.getByTestId("agent-claim").locator(".agent-connection-hint"),
      ).toContainText("MCP first, then the verified CLI or no-install HTTP");
      const message = panel.getByTestId("agent-copy-text");
      await expect
        .poll(async () => /^Claim: .+$/mu.test(await message.inputValue()), {
          timeout: 30_000,
        })
        .toBe(true);
      const handoff = await message.inputValue();
      expect(handoff.includes("I authorize MCP first")).toBe(true);
      let claim: { claimCode: string };
      try {
        claim = JSON.parse(/^Claim: (.+)$/mu.exec(handoff)![1]!);
      } catch {
        throw new Error("Connection handoff must contain a JSON Claim");
      }
      const directory = await mkdtemp(join(tmpdir(), "icm-first-connect-"));
      let mcp: ReturnType<typeof startMcp> | undefined;
      let verifyEmpty: () => Promise<void>;
      try {
        if (transport === "MCP") {
          mcp = startMcp(baseURL!, join(directory, "connector.json"));
          await mcp.request("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "first-connection-acceptance", version: "1" },
          });
          mcp.notify("notifications/initialized");
          const status = await mcp.tool("connection_status", {
            refresh: false,
          });
          expect(status.runtime.apiOrigin).toBe(new URL(page.url()).origin);
          const paired = await mcp.tool("connect", claim);
          expect(paired).toMatchObject({
            ok: true,
            projectRead: "ready",
            access: { scopes: expect.arrayContaining(["circuit.snapshot"]) },
            context: {
              workspaceId: expect.any(String),
              documentId: "document-main",
              revision: 0,
            },
          });

          const context = paired.context;
          expect(context).toMatchObject({
            documentId: "document-main",
            instanceCount: 0,
          });
          const edited = await mcp.tool("apply_actions", {
            documentId: context.documentId,
            actions: [
              {
                kind: "place-component",
                symbol: "resistor",
                reference: "R1",
                position: { x: 300, y: 200 },
              },
            ],
          });
          expect(edited.ok).toBe(true);
          verifyEmpty = async () => {
            expect(
              await mcp!.tool("get_context", { refresh: true }),
            ).toMatchObject({ instanceCount: 0, connection: "online" });
          };
        } else {
          // Raw wire requests: no adapter package, Agent client, or MCP registration.
          const kitUrl = /Kit README at (\S+)/u.exec(handoff)?.[1];
          expect(kitUrl).toBe(baseURL + "/api/agent/kit");
          const kitResponse = await request.get(kitUrl!);
          expect(kitResponse.ok()).toBe(true);
          const kit = await kitResponse.json();
          const guide = kit.files.find(
            (file: { path: string }) => file.path === "README.md",
          ).content as string;
          const reads = [...guide.matchAll(/```json\s+([\s\S]+?)```/gu)].map(
            ([, json]) => JSON.parse(json!),
          );
          expect(reads.map((read) => read.operation)).toEqual([
            "capabilities",
            "snapshot",
          ]);
          expect(JSON.stringify(kit)).toContain(
            "authorized bootstrap fallback",
          );
          expect(
            (await request.get(`${baseURL}/api/agent/openapi.json`)).ok(),
          ).toBe(true);
          const headers = { "x-agent-redemption": crypto.randomUUID() };
          const redeem = () =>
            request
              .post(`${baseURL}/api/agent/claims`, {
                data: claim,
                headers,
                maxRedirects: 0,
              })
              .catch(() => {
                throw new Error("Claim request failed");
              });
          // Discard the first reply. Only the original keyed caller retries.
          await (await redeem()).dispose();
          const claimed = await redeem();
          expect(claimed.ok()).toBe(true);
          const session = await claimed.json();
          const circuit = async (data: Record<string, unknown>) => {
            const response = await request
              .post(
                `${baseURL}/api/agent/sessions/${session.sessionId}/circuit`,
                {
                  headers: {
                    Authorization: `Bearer ${session.agentToken}`,
                    "x-agent-context": session.contextRevision,
                  },
                  data: {
                    apiVersion: "3.0",
                    requestId: crypto.randomUUID(),
                    documentId: session.documentIds[0],
                    ...data,
                  },
                },
              )
              .catch(() => {
                throw new Error("Circuit request failed");
              });
            expect(response.ok()).toBe(true);
            const result = await response.json();
            expect(result.ok).toBe(true);
            return result;
          };
          await expect(page.getByTestId("open-agent")).toHaveAttribute(
            "data-connection",
            "live",
          );
          for (const example of reads) {
            const data = {
              ...example,
              requestId: crypto.randomUUID(),
              ...(example.documentId
                ? { documentId: session.documentIds[0] }
                : {}),
            };
            const response = await request.post(
              baseURL + "/api/agent/sessions/" + session.sessionId + "/circuit",
              {
                headers: {
                  Authorization: "Bearer " + session.agentToken,
                  "x-agent-context": session.contextRevision,
                },
                data,
                maxRedirects: 0,
              },
            );
            const result = await response.json();
            expect(result.ok).toBe(true);
            if (data.operation === "snapshot") {
              expect(response.headers()["x-agent-workspace"]).toBeTruthy();
              expect(result.context.document).toMatchObject({
                id: session.documentIds[0],
                revision: 0,
              });
              expect(result.context.project.id).toBe(session.projectId);
            }
          }
          const before = await circuit({ operation: "snapshot" });
          expect(before.snapshot.document.instances).toHaveLength(0);
          const edited = await circuit({
            operation: "transact",
            transactionId: crypto.randomUUID(),
            expectedRevision: before.revision,
            edits: [
              {
                kind: "add_instance",
                instance: placedInstance("R-http", "resistor", 300, 200),
              },
            ],
          });
          expect(edited.applied).toBe(true);
          verifyEmpty = async () => {
            expect(
              (await circuit({ operation: "snapshot" })).snapshot.document
                .instances,
            ).toHaveLength(0);
          };
        }
        // Pairing closes the dialog; the header's Agent button lights up.
        await expect(panel).toHaveCount(0);
        await expect(page.getByTestId("open-agent")).toHaveAttribute(
          "data-connection",
          "live",
        );
        await expect(page.getByTestId("active-instance-count")).toHaveText("1");
        await page.getByTestId("draw-tool-undo").click();
        await expect(page.getByTestId("active-instance-count")).toHaveText("0");
        await verifyEmpty();
      } finally {
        await mcp?.close();
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});

test("paired MCP reads the Netlist panel's RNL export in both dialects", async ({
  page,
  baseURL,
}) => {
  const project = exampleProject("simulation-rc.icproj.json");
  await openProject(page, project);
  await expect(page.getByRole("tab", { selected: true })).toContainText(
    project.name,
  );
  await page.getByTestId("open-agent").click();
  const handoff = page
    .getByTestId("connect-agent-panel")
    .getByTestId("agent-copy-text");
  await expect
    .poll(async () => /^Claim: .+$/mu.test(await handoff.inputValue()), {
      timeout: 30_000,
    })
    .toBe(true);
  const claim = JSON.parse(
    /^Claim: (.+)$/mu.exec(await handoff.inputValue())![1]!,
  );
  const directory = await mkdtemp(join(tmpdir(), "icm-agent-rnl-"));
  const mcp = startMcp(baseURL!, join(directory, "connector.json"));
  try {
    await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "rnl-export-acceptance", version: "1" },
    });
    mcp.notify("notifications/initialized");
    expect((await mcp.tool("connect", claim)).ok).toBe(true);
    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    const panel = await showNetlistPanel(page);
    for (const format of ["spice", "spectre"]) {
      const reply = await mcp.tool("netlist_code", {
        action: "read",
        format,
        rnl: true,
      });
      expect(reply).toMatchObject({
        ok: true,
        netlist: { format, status: "ready", rnl: true },
        cells: [],
      });
      expect(reply.netlist.text).toContain("@WIRE");
      await panel.getByLabel("Netlist format").selectOption(format + "+rnl");
      await expect(
        panel.getByRole("textbox", { name: "RNL netlist code", exact: true }),
      ).toBeVisible();
      await panel.getByTestId("copy-netlist-panel").click();
      await expect
        .poll(() =>
          page.evaluate(async () =>
            (await navigator.clipboard.readText()).replace(/\r\n?/gu, "\n"),
          ),
        )
        .toBe(reply.netlist.text.replace(/\r\n?/gu, "\n"));
    }
  } finally {
    await mcp.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Gallery Agent copies the Claim-free start message with its edited task", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const agentRequests: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/agent/"))
      agentRequests.push(request.url());
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  const panel = page.getByRole("group", { name: "Use an Agent" });
  const task = panel.getByRole("textbox", { name: "Task for your Agent" });
  await expect(task).toHaveValue(/SKY130 OTAs/u);
  await task.fill("List public bandgaps with a Sim badge.");
  await panel.getByRole("button", { name: "Copy message" }).click();
  await expect(panel.getByRole("status")).toHaveText("Copied");
  const message = await page.evaluate(() => navigator.clipboard.readText());
  const origin = new URL(page.url()).origin;
  expect(message).toContain(`Work in Analog Canvas at ${origin}.`);
  expect(message).toContain("open_canvas({})");
  expect(message).toContain(`${origin}/api/agent/mcp-manifest.json`);
  expect(message).toMatch(/Task: List public bandgaps with a Sim badge\.$/u);
  expect(message).not.toMatch(/claim/iu);
  // Copying is the whole handoff: no session or Agent runtime is created.
  expect(agentRequests).toEqual([]);
});

test("the quick tour's Agent setup copies the start message with the 5T OTA download", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/new");
  await page.getByRole("button", { name: "Agent setup", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Copy message" }).click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Copied. Review it before sending.",
  );
  const message = await page.evaluate(() => navigator.clipboard.readText());
  expect(message).toContain("open_canvas({})");
  expect(message).not.toMatch(/claim/iu);
  const project = /project from (\S+), save it as (\S+) and open it/u.exec(
    message,
  );
  if (!project) throw new Error("The task names no project download");
  // import_file opens only a name ending in .icproj or .icproj.json.
  expect(project[2]).toMatch(/\.icproj(?:\.json)?$/u);
  const download = await page.request.get(project[1]!);
  expect(download.ok()).toBe(true);
  expect(JSON.stringify(await download.json())).toContain("AC response (TT)");
});
