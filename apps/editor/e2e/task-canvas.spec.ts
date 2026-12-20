import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  expect,
  test as base,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import type { AgentFileResourceRequest } from "@icm/agent-adapter";
import { BROWSER_LAUNCH_RENEWAL_PATH } from "@icm/agent-adapter/browser-launch";
import { AgentHttpClient, AgentSessionClient } from "@icm/agent-client";
import { parseProject } from "@icm/project-protocol";
import { runHttpCommand } from "../../mcp-server/src/http-cli.js";
import { createOperationSession } from "../../mcp-server/src/operation-session.js";
import { assembleServer } from "../../mcp-server/src/server.js";
import { openEditor, readAgentClaim } from "./editor-fixtures.js";
import { clickRoute } from "./canvas-fixtures.js";
import { sessionUser, signIn } from "./gallery-fixtures.js";
import { regionalAccounts } from "./regional-auth-fixture.js";

const test = base.extend<{ accountName: string | null }>({
  accountName: async ({ page, context, baseURL }, provideAccount) => {
    const editorUrl = new URL(baseURL!);
    // A deployed-site run still exercises the full task lifecycle. The
    // isolated account cookie is available only on loopback.
    if (editorUrl.hostname !== "127.0.0.1") {
      await provideAccount(null);
      return;
    }
    const accountName = "canvas-task-member";
    const accounts = await regionalAccounts(editorUrl.origin);
    try {
      await page.goto(accounts.origin + "/account");
      await page.getByTestId("account-signin").locator("summary").click();
      await page.getByTestId("signin-email").click();
      await page
        .getByLabel("邮箱", { exact: true })
        .fill(`${accountName}@example.test`);
      await page.getByRole("button", { name: "发送验证码" }).click();
      await expect.poll(accounts.emailCode).toMatch(/^\d{6}$/u);
      await page
        .getByLabel("验证码", { exact: true })
        .fill(accounts.emailCode());
      await page.getByRole("button", { name: "验证并继续" }).click();
      await expect(page).toHaveURL(accounts.origin + "/account");
      await expect(page.getByTestId("account-name")).toHaveText(accountName);
      await page.close();

      // Forward the launched editor's account reads to the isolated Auth
      // service. The browser supplies its existing loopback session cookie.
      await context.route(
        (url) =>
          url.origin === editorUrl.origin &&
          ["/api/auth/me", "/api/auth/providers"].includes(url.pathname),
        async (route) => {
          const url = new URL(route.request().url());
          const response = await route.fetch({
            url: accounts.origin + url.pathname,
          });
          await route.fulfill({ response });
        },
      );
      await provideAccount(accountName);
    } finally {
      await accounts.close();
    }
  },
});

// The one-time editor proof is posted in the browser, never in test artifacts.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
test.use({ trace: "off", screenshot: "off" });

/** Approve only this task, whether the page also offers remembering the device. */
const allowOnce = /^(Allow|Only) this time$/u;

async function openFileTask(
  browser: BrowserContext,
  apiBaseUrl: string,
  connectorPath: string,
) {
  let canvas: Page | undefined;
  const server = assembleServer({
    apiBaseUrl,
    connectorPath,
    openBrowser: async (url) => {
      canvas = await browser.newPage();
      await canvas.goto(url);
    },
  });
  const call = async (name: string, args: object) => {
    const result = await server.handler.callTool(name, args);
    const block = result.content[0];
    if (block?.type !== "text" || !block.text)
      throw new Error("Expected a tool receipt");
    return JSON.parse(block.text);
  };
  const opening = call("open_canvas", {});
  await expect.poll(() => canvas !== undefined).toBe(true);
  const page = canvas!;
  await page.getByRole("button", { name: allowOnce }).click();
  const { taskRef, sessionId, context: original } = await opening;
  const tool = (name: string, args: object) => call(name, { ...args, taskRef });
  return { page, tool, taskRef, sessionId, original };
}

async function prepareReviewSource(rootPath: string) {
  const entryPath = "cells/cell.scs";
  const packagePath = join(rootPath, "draw.rnl");
  await mkdir(join(rootPath, "cells"), { recursive: true });
  await writeFile(
    join(rootPath, entryPath),
    [
      // The first line of a file is never read as RNL (2.2).
      "// review source",
      '// @RNL(type="header") { @VERSION("0.4");',
      '// @USE-PACKAGE(name="fixture", version="0.1", path="../draw.rnl");',
      '// @USE-PACKAGE(name="rnl-std-all", version="0.4"); }',
      "simulator lang=spectre",
      "subckt dut (IN OUT)",
      "C0 (IN OUT) process_mim w=3u l=2u",
      "R1 (IN OUT) resistor r=1k",
      "// @RNL {",
      // A master the file does not hold names no terminals: its pins bind
      // by position.
      '// #C0 @SET-SYMBOL(terminals=[[1, "p"], [2, "n"]]) $CAPACITOR => @PLACE(0, 0) => @ORIENT("R0");',
      '// #R1 @SET-SYMBOL $RESISTOR => @PLACE(8, 0) => @ORIENT("R0");',
      "// %j1 = (0,-10); %j2 = (8,-10);",
      '// &OUT @WIRE(mode="straight") {#C0:2 %j1};',
      '// &OUT @WIRE(mode="straight") {%j1 %j2};',
      '// &OUT @WIRE(mode="straight") {%j2 #R1:2};',
      "// }",
      "ends dut",
      "",
    ].join("\n"),
  );
  const packageText =
    '@RNL(type="header") { @VERSION("0.4"); @PACKAGE(name="fixture",version="0.1"); }\n@RNL { $FIXTURE = @DEFINE(roles=["level"]) {}; }\n';
  return { entryPath, packagePath, packageText };
}

test("a just-installed CLI opens a Canvas task in one command and works in it from the next", async ({
  context,
  baseURL,
  accountName: _accountName,
}, testInfo) => {
  const connectorPath = testInfo.outputPath("cli-connector.json");
  let canvas: Page | undefined;
  /** One `--http` command, a short-lived process of its own. */
  const command = async (name: string, args: object) => {
    const session = createOperationSession(
      {
        apiBaseUrl: baseURL!,
        connectorPath,
        openBrowser: async (url) => {
          canvas = await context.newPage();
          await canvas.goto(url);
        },
      },
      { shortLived: true },
    );
    try {
      const result = (await runHttpCommand(
        { toolSession: session },
        name,
        JSON.stringify(args),
      )) as { content: { text: string }[] };
      return JSON.parse(result.content[0]!.text);
    } finally {
      // The command's process exits, and its task lease with it.
      session.webTasks?.releaseSync();
      session.updates?.stop();
    }
  };
  const opening = command("open_canvas", {});
  await expect.poll(() => canvas !== undefined).toBe(true);
  await canvas!.getByRole("button", { name: allowOnce }).click();
  const opened = await opening;
  expect(opened).toMatchObject({
    ok: true,
    task: "new",
    projectRead: "ready",
  });
  expect(
    await command("get_context", { taskRef: opened.taskRef }),
  ).toMatchObject({ projectId: opened.context.projectId });
  expect(
    await command("open_canvas", { taskRef: opened.taskRef }),
  ).toMatchObject({
    ok: true,
    task: "resumed",
    browser: "reused",
    taskRef: opened.taskRef,
  });
});

test("delivers a local RNL revision into its own Project tab and reuses the edited copy", async ({
  context,
  baseURL,
  accountName: _accountName,
}, testInfo) => {
  const rootPath = testInfo.outputPath("source");
  const { entryPath, packagePath, packageText } =
    await prepareReviewSource(rootPath);
  const { page, tool, taskRef, sessionId, original } = await openFileTask(
    context,
    baseURL!,
    testInfo.outputPath("legacy-connector.json"),
  );
  const deliver = (path = entryPath) =>
    tool("import_file", {
      action: "open-local",
      rootPath,
      entryPath: path,
    });
  // A refusal reports the stages it ran: here only preparation.
  await expect(deliver()).resolves.toMatchObject({
    ok: false,
    error: { code: "FILE_DEPENDENCY_MISSING" },
    timingMs: {
      prepare: expect.any(Number),
      locate: 0,
      transfer: 0,
      import: 0,
      open: 0,
    },
  });
  const initialEdit = await tool("apply_actions", {
    actions: [
      {
        kind: "place-component",
        symbol: "resistor",
        reference: "R0",
        position: { x: 100, y: 100 },
      },
    ],
  });
  expect(initialEdit).toMatchObject({ ok: true, applied: true });
  await writeFile(packagePath, packageText);
  const loaded = await deliver();
  expect(loaded.ok, JSON.stringify(loaded.error)).toBe(true);
  expect(loaded.delivery.source.diagnostics).toEqual([
    expect.objectContaining({
      code: "RNL_IMPORT_PIN_NOT_ROUTED",
      message: expect.stringContaining("IN"),
    }),
  ]);
  expect(loaded).toMatchObject({
    ok: true,
    taskRef,
    sessionId,
    delivery: {
      disposition: "opened",
      modified: false,
      source: { format: "rnl", drawing: "partial", electrical: "verified" },
    },
  });
  const { source, workspaceId } = loaded.delivery;
  const nativePath = join(rootPath, "native.icproj.json");
  expect(
    await tool("export_file", { artifact: "project", outputPath: nativePath }),
  ).toMatchObject({ ok: true });
  const project = parseProject(await readFile(nativePath, "utf8"));
  expect(project.source.entry).toBe(entryPath);
  expect(project.source.files.map(({ path, hash }) => [path, hash])).toEqual(
    source.files.map(({ path, sha256 }: { path: string; sha256: string }) => [
      path,
      `sha256:${sha256}`,
    ]),
  );
  const drawn = project.documents.find(
    (item) => item.id === loaded.delivery.document.id,
  )!;
  expect(drawn.routes).toHaveLength(3);
  // The named points %j1 and %j2 join the three wires, one Junction each.
  expect(drawn.junctions.map((item) => item.position)).toEqual([
    { x: 0, y: 100 },
    { x: 80, y: 100 },
  ]);
  const ends = drawn.routes.flatMap((route) => [
    route.start,
    ...route.legs.map((leg) =>
      leg.to.kind === "endpoint" ? leg.to.endpoint : leg.to,
    ),
  ]);
  for (const junction of drawn.junctions)
    expect(
      ends.filter(
        (end) => end.kind === "junction" && end.junctionId === junction.id,
      ),
    ).toHaveLength(2);
  expect(source.files.map((file: { path: string }) => file.path)).toEqual([
    entryPath,
    "draw.rnl",
  ]);
  await page.getByRole("button", { name: "Project Info", exact: true }).click();
  const initial = await tool("get_context", {});
  expect(initial).toMatchObject({
    projectId: loaded.delivery.projectId,
    documentId: loaded.delivery.document.id,
  });
  expect(initial.projectId).not.toBe(original.projectId);
  const deliveredTarget = {
    workspaceId,
    projectId: loaded.delivery.projectId,
    structureRevision: loaded.delivery.structureRevision,
    documentId: loaded.delivery.document.id,
    revision: loaded.delivery.document.revision,
    sourceVersion: source.version,
  };
  const picture = (name: string, request: object) =>
    tool("export_file", {
      artifact: "png",
      documentId: deliveredTarget.documentId,
      outputPath: testInfo.outputPath(`${name}.png`),
      ...request,
    });
  const legacy = await tool("export_file", {
    artifact: "svg",
    documentId: deliveredTarget.documentId,
    outputPath: testInfo.outputPath("review-legacy.svg"),
  });
  expect(legacy).toMatchObject({ ok: true });
  expect(legacy).not.toHaveProperty("review");
  const firstPicture = await picture("review-full", { includeReview: true });
  expect(firstPicture).toMatchObject({
    ok: true,
    taskRef,
    review: {
      ...deliveredTarget,
      workspaceGeneration: expect.any(String),
      unplacedInstances: 0,
    },
  });
  const target = {
    ...deliveredTarget,
    workspaceGeneration: firstPicture.review.workspaceGeneration,
  };
  expect(
    (await readFile(firstPicture.outputPath)).subarray(1, 4).toString(),
  ).toBe("PNG");
  await expect(tool("open_canvas", {})).resolves.toMatchObject({
    ok: true,
    browser: "reused",
    projectRead: "ready",
    context: { projectId: target.projectId, revision: target.revision },
  });
  const webTarget = (revision: number) => ({
    workspaceId,
    projectId: target.projectId,
    structureRevision: target.structureRevision,
    cells: expect.arrayContaining([
      expect.objectContaining({ documentId: target.documentId, revision }),
    ]),
  });
  const reviewWorkspaces = () =>
    tool("project_cells", {
      action: "workspace",
      request: { action: "list", includeReview: true },
    });
  const web = await reviewWorkspaces();
  expect(web).toMatchObject({
    ok: true,
    result: {
      activeWorkspaceId: workspaceId,
      projects: expect.arrayContaining([
        expect.objectContaining({
          ...webTarget(target.revision),
          review: {
            workspaceGeneration: target.workspaceGeneration,
            sourceVersion: target.sourceVersion,
            activeDocumentId: target.documentId,
          },
        }),
      ]),
    },
  });
  const bounds = { x: -20, y: -20, width: 40, height: 50 };
  const detail = await picture("review-detail", { expected: target, bounds });
  expect(detail).toMatchObject({ ok: true, review: { ...target, bounds } });
  const detailBytes = await readFile(detail.outputPath);
  expect([detailBytes.readUInt32BE(16), detailBytes.readUInt32BE(20)]).toEqual([
    120, 150,
  ]);
  expect(
    await tool("apply_actions", {
      actions: [
        {
          kind: "place-component",
          symbol: "resistor",
          reference: "R2",
          position: { x: 200, y: 200 },
        },
      ],
    }),
  ).toMatchObject({ ok: true, applied: true });
  const reused = await deliver();
  expect(reused).toMatchObject({
    delivery: {
      disposition: "reused",
      workspaceId,
      modified: true,
      source: { version: source.version },
    },
    timingMs: { import: 0, transfer: 0 },
  });
  expect(reused.delivery.document.revision).toBeGreaterThan(
    loaded.delivery.document.revision,
  );
  await expect(
    picture("review-stale", { expected: target, bounds }),
  ).resolves.toMatchObject({
    ok: false,
    error: { code: "REVIEW_TARGET_CHANGED" },
  });
  const currentPicture = await picture("review-current", { bounds });
  expect(currentPicture).toMatchObject({
    ok: true,
    review: {
      ...target,
      revision: reused.delivery.document.revision,
    },
  });
  // A part placed but not wired still prevents an electrical comparison.
  expect(await tool("review_delivery", {})).toMatchObject({
    ok: true,
    comparison: {
      status: "inconclusive",
      reasons: expect.arrayContaining([
        "The current structural export is blocked",
      ]),
    },
  });
  await page.reload();
  expect(await tool("open_canvas", {})).toMatchObject({ ok: true, sessionId });
  expect(await deliver()).toMatchObject({
    ok: true,
    delivery: {
      disposition: "reused",
      previousRevision: "recovered-snapshot",
      workspaceId,
      modified: true,
      source: { version: source.version },
    },
  });
  const editedTarget = { ...target, revision: currentPicture.review.revision };
  await expect(
    picture("review-before-recovery", { expected: editedTarget, bounds }),
  ).resolves.toMatchObject({
    ok: false,
    error: { code: "REVIEW_TARGET_CHANGED" },
  });
  const recoveredPicture = await picture("review-recovered", { bounds });
  expect(recoveredPicture).toMatchObject({
    ok: true,
    review: {
      workspaceId,
      revision: editedTarget.revision,
      sourceVersion: source.version,
    },
  });
  expect(recoveredPicture.review.workspaceGeneration).not.toBe(
    editedTarget.workspaceGeneration,
  );
  const recoveredWeb = await reviewWorkspaces();
  expect(recoveredWeb).toMatchObject({
    ok: true,
    result: {
      activeWorkspaceId: workspaceId,
      projects: expect.arrayContaining([
        expect.objectContaining({
          ...webTarget(editedTarget.revision),
          review: {
            workspaceGeneration: recoveredPicture.review.workspaceGeneration,
            sourceVersion: target.sourceVersion,
            activeDocumentId: target.documentId,
          },
        }),
      ]),
    },
  });
  await writeFile(packagePath, packageText + "\n");
  const newer = await deliver();
  expect(newer).toMatchObject({
    ok: true,
    delivery: { disposition: "opened", modified: false },
  });
  expect(newer.delivery.source.version).not.toBe(source.version);
  expect(newer.delivery.workspaceId).not.toBe(workspaceId);
  const roster = await tool("project_cells", {
    action: "workspace",
    request: { action: "list" },
  });
  const blank = roster.result.projects.find(
    (item: { projectId: string }) => item.projectId === original.projectId,
  );
  expect(blank).toBeDefined();
  expect(blank).not.toHaveProperty("review");
  await tool("project_cells", {
    action: "workspace",
    request: { action: "activate", workspaceId: blank.workspaceId },
  });
  await tool("project_cells", {
    action: "bind-workspace",
    workspaceId: blank.workspaceId,
  });
  expect(await tool("get_context", { refresh: true })).toMatchObject({
    projectId: original.projectId,
    instanceCount: 1,
  });

  await writeFile(
    join(rootPath, "plain.sp"),
    "* plain\n.subckt plain A B\nR1 A B 1k\n.ends\n",
  );
  const undrawn = await deliver("plain.sp");
  expect(undrawn).toMatchObject({
    ok: true,
    delivery: {
      source: {
        format: "spice",
        drawing: "not-provided",
        electrical: "not-verified",
      },
    },
  });
  await page
    .getByRole("button", { name: "Close tab plain (SPICE Import)" })
    .click();
  await page.getByRole("button", { name: "Close without saving" }).click();
  const reopened = await deliver("plain.sp");
  expect(reopened).toMatchObject({
    ok: true,
    delivery: {
      disposition: "opened",
      previousRevision: "unconfirmed",
      source: { version: undrawn.delivery.source.version },
    },
  });
  expect(reopened.delivery.workspaceId).not.toBe(undrawn.delivery.workspaceId);
  await writeFile(
    join(rootPath, "plain.scs"),
    "simulator lang=spectre\nsubckt plain (A B)\nR1 (A B) resistor r=1k\nends plain\n",
  );
  const spectre = await deliver("plain.scs");
  expect(spectre, JSON.stringify(spectre.error)).toMatchObject({
    ok: true,
    delivery: { source: { format: "spectre", drawing: "not-provided" } },
  });
  const openedProject = await deliver("native.icproj.json");
  expect(openedProject, JSON.stringify(openedProject.error)).toMatchObject({
    ok: true,
    delivery: { source: { format: "project", drawing: "native" } },
  });
  expect(
    await tool("import_file", {
      action: "open",
      candidateId: "wrong-candidate",
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "FILE_CANDIDATE_NOT_FOUND" },
  });
  await writeFile(join(rootPath, "invalid.icproj.json"), "{}");
  expect(await deliver("invalid.icproj.json")).toMatchObject({
    ok: false,
    error: { code: "FILE_IMPORT_FAILED" },
  });
  await tool("disconnect", {});
});

test("copies several review notes with their selected objects and source version", async ({
  context,
  baseURL,
  accountName: _accountName,
}, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const rootPath = testInfo.outputPath("source");
  const { entryPath, packagePath, packageText } =
    await prepareReviewSource(rootPath);
  await writeFile(packagePath, packageText);
  const { page, tool } = await openFileTask(
    context,
    baseURL!,
    testInfo.outputPath("connector.json"),
  );
  const loaded = await tool("import_file", {
    action: "open-local",
    rootPath,
    entryPath,
  });
  expect(loaded).toMatchObject({ ok: true });
  const snapshotPath = testInfo.outputPath("fixture.icproj.json");
  expect(
    await tool("export_file", {
      artifact: "project",
      outputPath: snapshotPath,
    }),
  ).toMatchObject({ ok: true });
  const project = parseProject(await readFile(snapshotPath, "utf8"));
  const cell = project.documents.find(
    ({ id }) => id === loaded.delivery.document.id,
  )!;
  const resistor = cell.instances.find(({ reference }) => reference === "R1")!;
  const capacitor = cell.instances.find(({ reference }) => reference === "C0")!;
  const net = cell.nets.find(({ id }) =>
    cell.routes.some(({ netId }) => netId === id),
  )!;

  const projectInfo = page.getByRole("button", {
    name: "Project Info",
    exact: true,
  });
  await projectInfo.click();
  await expect(page.getByText("Imported source", { exact: true })).toHaveCount(
    0,
  );
  await page
    .getByRole("button", { name: "Review feedback", exact: true })
    .click();
  const comment = page.getByLabel("Review comment");
  const add = page.getByRole("button", { name: "Add note", exact: true });
  const copy = page.getByRole("button", {
    name: "Copy review feedback",
    exact: true,
  });
  const clipboard = async () =>
    (await page.evaluate(() => navigator.clipboard.readText())).replaceAll(
      "\r\n",
      "\n",
    );
  await comment.fill("Check the complete Cell.");
  await add.click();

  const closeInfo = page
    .getByTestId("reference-panel")
    .getByRole("button", { name: "Close", exact: true });
  await closeInfo.click();
  await page.getByTestId(`hit-${resistor.id}`).click();
  await page.keyboard.press("Control+a");
  await expect(page.getByTestId(`hit-${capacitor.id}`)).toHaveClass(
    /selected/u,
  );
  await expect(page.getByTestId(`route-hit-${cell.routes[1]!.id}`)).toHaveClass(
    /selected/u,
  );
  await projectInfo.click();
  await comment.fill("Check these devices and this Net together.");

  // An edit before adding the note must not advance its reviewed revision.
  expect(
    await tool("apply_actions", {
      actions: [
        {
          kind: "set-property",
          target: { kind: "instance", reference: "R1" },
          set: { value: "2k" },
        },
      ],
    }),
  ).toMatchObject({ ok: true, applied: true });
  // Closing the panel and selecting a wire keeps the draft's original targets.
  await closeInfo.click();
  await page.keyboard.press("Control+d");
  await clickRoute(page, cell.routes[1]!.id);
  await projectInfo.click();
  await expect(comment).toHaveValue(
    "Check these devices and this Net together.",
  );
  await add.click();
  await comment.fill("Check this Net.");
  await copy.click();
  await expect(
    page.getByText("Copied 3 notes. Paste them into the Agent chat.", {
      exact: true,
    }),
  ).toBeVisible();
  const text = await clipboard();
  expect(text).toContain(`Source version: ${loaded.delivery.source.version}`);
  expect(text).toContain(
    `Cell: ${cell.name} (${cell.id})\nCell revision: ${cell.revision}\n\nCheck the complete Cell.`,
  );
  const group = text.split("Note 2\n")[1]?.split("\n\nNote 3")[0] ?? "";
  expect(group).toContain(`Cell revision: ${cell.revision}\n`);
  expect(group).toContain(`Object: C0 (instance ${capacitor.id})`);
  expect(group).toContain(`Object: R1 (instance ${resistor.id})`);
  expect(group.match(new RegExp(`\\(net ${net.id}\\)`, "gu"))).toHaveLength(1);
  expect(group).toContain("Check these devices and this Net together.");
  const netNote = text.split("Note 3\n")[1] ?? "";
  expect(netNote).toContain(
    `Object: OUT (net ${net.id})\nSource: unavailable\n\nCheck this Net.`,
  );
  expect(netNote).not.toContain("(instance ");
  expect(Number(/^Cell revision: (\d+)$/mu.exec(netNote)?.[1])).toBeGreaterThan(
    cell.revision,
  );
  await tool("disconnect", {});
});

test("copies feedback for a locally delivered native Project", async ({
  context,
  baseURL,
}, testInfo) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const { page, tool } = await openFileTask(
    context,
    baseURL!,
    testInfo.outputPath("connector.json"),
  );
  expect(
    await tool("apply_actions", {
      actions: [
        {
          kind: "place-component",
          symbol: "resistor",
          reference: "R1",
          position: { x: 200, y: 200 },
          parameters: { value: "1k" },
        },
      ],
    }),
  ).toMatchObject({ ok: true, applied: true });
  const rootPath = testInfo.outputPath("source");
  const entryPath = "native.icproj.json";
  const outputPath = join(rootPath, entryPath);
  expect(
    await tool("export_file", { artifact: "project", outputPath }),
  ).toMatchObject({
    ok: true,
  });
  const project = parseProject(await readFile(outputPath, "utf8"));
  expect(project.source.files).toHaveLength(0);
  const loaded = await tool("import_file", {
    action: "open-local",
    rootPath,
    entryPath,
  });
  expect(loaded).toMatchObject({
    ok: true,
    delivery: { source: { format: "project" } },
  });
  const cell = project.documents.find(
    ({ id }) => id === loaded.delivery.document.id,
  )!;
  const resistor = cell.instances.find(({ reference }) => reference === "R1")!;

  await page.getByTestId(`hit-${resistor.id}`).click();
  await page.getByRole("button", { name: "Project Info", exact: true }).click();
  await page
    .getByRole("button", { name: "Review feedback", exact: true })
    .click();
  await page.getByLabel("Review comment").fill("Check this resistor.");
  await page
    .getByRole("button", { name: "Copy review feedback", exact: true })
    .click();
  await expect(
    page.getByText("Copied. Paste it into the Agent chat."),
  ).toBeVisible();
  const feedback = await page.evaluate(() => navigator.clipboard.readText());
  expect(feedback).toContain(
    `Source version: ${loaded.delivery.source.version}`,
  );
  expect(feedback).toContain(
    `Project: ${loaded.delivery.projectId} (structure revision`,
  );
  expect(feedback).toContain(`Object: R1 (instance ${resistor.id})`);
  expect(feedback).toContain("Source: unavailable");
  await tool("disconnect", {});
});

test("reads the whole design against the delivered netlist, whichever Cell is open", async ({
  context,
  baseURL,
  accountName: _accountName,
}, testInfo) => {
  const rootPath = testInfo.outputPath("source");
  await mkdir(join(rootPath, "cells"), { recursive: true });
  const entryPath = "dut.scs";
  const childPath = join(rootPath, "cells", "load.scs");
  const child = [
    "// original source",
    "",
    "subckt load (A B C)",
    "R1 (A B) resistor r=1k",
    "R2 (A B) resistor r=3k",
    "R3 (A C) resistor r=5k",
    "R5 (B C) resistor r=6k",
    "ends load",
    "",
  ].join("\n");
  await writeFile(
    join(rootPath, entryPath),
    'simulator lang=spectre\ninclude "cells/load.scs"\nsubckt dut (A B C)\nX1 (A B C) load\nends dut\n',
  );
  await writeFile(childPath, child);
  const { tool } = await openFileTask(
    context,
    baseURL!,
    testInfo.outputPath("connector.json"),
  );
  const loaded = await tool("import_file", {
    action: "open-local",
    rootPath,
    entryPath,
  });
  expect(loaded).toMatchObject({ ok: true });
  const { version } = loaded.delivery.source;
  const exportedPath = testInfo.outputPath("fixture.icproj.json");
  expect(
    await tool("export_file", {
      artifact: "project",
      outputPath: exportedPath,
    }),
  ).toMatchObject({ ok: true });
  const project = parseProject(await readFile(exportedPath, "utf8"));
  const load = project.documents.find(({ name }) => name === "load")!;
  const top = project.documents.find(({ name }) => name === "dut")!;
  const unchanged = await tool("review_delivery", {});
  expect(unchanged, JSON.stringify(unchanged)).toMatchObject({
    ok: true,
    delivery: {
      workspaceId: loaded.delivery.workspaceId,
      source: { entryPath, version },
      incompleteCells: expect.any(Array),
    },
    comparison: { status: "equal", sourceVersion: version, differences: [] },
  });
  // The child Cell is open; edits in it and in the top Cell both count.
  expect(
    await tool("circuit_view", {
      documentId: load.id,
      actions: [{ kind: "focus", intent: { kind: "activate-document" } }],
    }),
  ).toMatchObject({ ok: true });
  const pin = (instance: string, name: string) => ({
    kind: "pin",
    instance,
    pin: name,
  });
  const batches = [
    // Moving a part changes no electrical fact.
    [
      {
        kind: "move",
        target: { kind: "instance", reference: "R1" },
        position: { x: 200, y: 120 },
      },
    ],
    [
      {
        kind: "set-property",
        target: { kind: "instance", reference: "R1" },
        set: { value: "2k" },
      },
    ],
    [{ kind: "delete", target: { kind: "instance", reference: "R3" } }],
    [
      {
        kind: "move",
        target: { kind: "instance", reference: "R2" },
        position: { x: 400, y: 120 },
      },
      {
        kind: "move",
        target: { kind: "instance", reference: "R5" },
        position: { x: 600, y: 120 },
      },
      { kind: "disconnect", target: pin("R2", "2") },
    ],
    [{ kind: "connect", from: pin("R2", "2"), to: pin("R5", "2") }],
    [
      {
        kind: "place-component",
        symbol: "resistor",
        reference: "R4",
        position: { x: 200, y: 320 },
        parameters: { value: "4k" },
      },
    ],
    [
      { kind: "connect", from: pin("R4", "1"), to: pin("R1", "1") },
      { kind: "connect", from: pin("R4", "2"), to: pin("R5", "2") },
    ],
  ].map((actions) => ({ documentId: load.id, actions }));
  batches.push(
    {
      documentId: top.id,
      actions: [
        {
          kind: "place-component",
          symbol: "resistor",
          reference: "R9",
          position: { x: 400, y: 400 },
          parameters: { value: "9k" },
        },
      ],
    },
    {
      documentId: top.id,
      actions: [
        { kind: "connect", from: pin("R9", "1"), to: pin("X1", "A") },
        { kind: "connect", from: pin("R9", "2"), to: pin("X1", "B") },
      ],
    },
  );
  for (const batch of batches) {
    const changed = await tool("apply_actions", batch);
    expect(changed, JSON.stringify(changed)).toMatchObject({
      ok: true,
      applied: true,
    });
  }
  const changes = await tool("review_delivery", {});
  expect(changes, JSON.stringify(changes)).toMatchObject({
    ok: true,
    comparison: {
      status: "different",
      sourceVersion: version,
      differences: expect.arrayContaining([
        expect.objectContaining({
          kind: "parameter",
          cell: "load",
          source: { path: "cells/load.scs", line: 4 },
        }),
        expect.objectContaining({
          kind: "connection",
          cell: "load",
          object: "r2:1",
          source: { path: "cells/load.scs", line: 5 },
        }),
        expect.objectContaining({
          kind: "device",
          cell: "load",
          object: "r3",
          actual: false,
          source: { path: "cells/load.scs", line: 6 },
        }),
        expect.objectContaining({
          kind: "device",
          cell: "load",
          object: "r4",
          actual: expect.objectContaining({
            terminals: [
              { name: "1", net: "A" },
              { name: "2", net: "C" },
            ],
          }),
        }),
        expect.objectContaining({
          kind: "device",
          cell: "dut",
          object: "r9",
          actual: expect.objectContaining({
            terminals: [
              { name: "1", net: "A" },
              { name: "2", net: "B" },
            ],
          }),
        }),
      ]),
    },
  });
  // Canvas only reads; the Agent writes the source files.
  expect(await readFile(childPath, "utf8")).toBe(child);
  await tool("disconnect", {});
});

test("reads a saved Project against the netlist it was imported from", async ({
  context,
  baseURL,
  accountName: _accountName,
}, testInfo) => {
  const rootPath = testInfo.outputPath("source");
  const { entryPath, packagePath, packageText } =
    await prepareReviewSource(rootPath);
  await writeFile(packagePath, packageText);
  const { page, tool } = await openFileTask(
    context,
    baseURL!,
    testInfo.outputPath("connector.json"),
  );
  const deliver = (path: string) =>
    tool("import_file", { action: "open-local", rootPath, entryPath: path });
  const loaded = await deliver(entryPath);
  expect(loaded).toMatchObject({ ok: true });
  const { version } = loaded.delivery.source;
  expect(
    await tool("export_file", {
      artifact: "project",
      outputPath: join(rootPath, "saved.icproj.json"),
    }),
  ).toMatchObject({ ok: true });
  const reopened = await deliver("saved.icproj.json");
  expect(reopened, JSON.stringify(reopened.error)).toMatchObject({
    ok: true,
    delivery: { source: { format: "project" } },
  });
  expect(reopened.delivery.source.version).not.toBe(version);
  expect(await tool("review_delivery", {})).toMatchObject({
    ok: true,
    delivery: {
      workspaceId: reopened.delivery.workspaceId,
      source: { entryPath, version },
    },
    comparison: { status: "equal", sourceVersion: version },
  });
  // Reopening a native Project with its original netlist still allows review.
  const feedback = page.getByRole("button", {
    name: "Review feedback",
    exact: true,
  });
  if (!(await feedback.isVisible()))
    await page
      .getByRole("button", { name: "Project Info", exact: true })
      .click();
  await expect(feedback).toBeVisible();
  await tool("disconnect", {});
});

test("chooses a same-name generic model in Properties and reopens the saved choice", async ({
  context,
  baseURL,
  accountName: _accountName,
}, testInfo) => {
  const rootPath = testInfo.outputPath("source");
  const entryPath = "top.sp";
  await mkdir(rootPath, { recursive: true });
  await writeFile(
    join(rootPath, entryPath),
    [
      "* external model",
      ".subckt top d g s b",
      "M1 d g s b NMOS w=1u l=30n",
      "M2 d g s b NMOS w=2u l=30n",
      ".ends top",
    ].join("\n"),
  );
  const { page, tool } = await openFileTask(
    context,
    baseURL!,
    testInfo.outputPath("connector.json"),
  );
  const openLocal = (path: string, modelTypes?: Record<string, string>) =>
    tool("import_file", {
      action: "open-local",
      rootPath,
      entryPath: path,
      ...(modelTypes ? { modelTypes } : {}),
    });
  const save = async (path: string) => {
    const outputPath = join(rootPath, path);
    expect(
      await tool("export_file", { artifact: "project", outputPath }),
    ).toMatchObject({ ok: true });
    return parseProject(await readFile(outputPath, "utf8"));
  };
  const loaded = await openLocal(entryPath, { NMOS: "nmos" });
  expect(loaded, JSON.stringify(loaded.error)).toMatchObject({ ok: true });
  const original = (await save("before.icproj.json")).documents.find(
    ({ netlist }) => netlist?.name === "top",
  )!;
  const m1 = original.instances.find(({ reference }) => reference === "M1")!;
  if (!m1.placement) {
    const placed = await tool("advanced_transact", {
      documentId: original.id,
      edits: [
        {
          kind: "place_instance",
          instanceId: m1.id,
          placement: {
            position: { x: 360, y: 220 },
            rotation: 0,
            mirror: "none",
          },
        },
      ],
    });
    expect(placed, JSON.stringify(placed)).toMatchObject({ ok: true });
  }

  await page.getByTestId(`hit-${m1.id}`).click({ force: true });
  const properties = page.getByRole("region", { name: "Component properties" });
  if (!(await properties.isVisible())) await page.keyboard.press("q");
  const choose = properties.getByRole("button", { name: "Use generic NMOS" });
  await expect(choose).toBeVisible();
  await choose.click();
  await expect(choose).toBeHidden();

  const readNetlist = () =>
    tool("netlist_code", {
      action: "read",
      format: "spice",
      documentId: original.id,
    });
  const exported = await readNetlist();
  expect(exported, JSON.stringify(exported.error)).toMatchObject({
    ok: true,
    netlist: {
      text: expect.stringMatching(/^M1 d g s b CANVAS_NMOS /mu),
      diagnostics: expect.arrayContaining([
        expect.objectContaining({
          code: "GENERIC_MOS_MODEL",
          severity: "info",
          objectIds: [m1.id],
        }),
      ]),
    },
  });
  expect(exported.netlist.text).toMatch(/^M2 d g s b NMOS /mu);
  const savedPath = "selected.icproj.json";
  const saved = (await save(savedPath)).documents.find(
    ({ id }) => id === original.id,
  )!;
  expect(saved.importReference).toEqual(original.importReference);
  expect(
    saved.instances.find(({ id }) => id === m1.id)?.importProvenance,
  ).toEqual(m1.importProvenance);

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  expect((await readNetlist()).netlist.text).not.toContain(".model");
  const agent = await tool("apply_actions", {
    documentId: original.id,
    actions: [{ kind: "set-model", instanceId: m1.id, model: "NMOS" }],
  });
  expect(agent, JSON.stringify(agent)).toMatchObject({ ok: true });
  expect((await readNetlist()).netlist.text).toBe(exported.netlist.text);

  expect(await openLocal(savedPath)).toMatchObject({ ok: true });
  expect((await readNetlist()).netlist.text).toBe(exported.netlist.text);
  await tool("disconnect", {});
});

test("delivers a Virtuoso netlist whose foundry library stays external, typed by the Agent", async ({
  context,
  baseURL,
  accountName: _accountName,
}, testInfo) => {
  // A Virtuoso netlist names its foundry's library by an absolute path: it
  // stays external and unread, and the Agent gives its models' device types.
  // A local card, a parameter and an analysis ride along unchanged. A task
  // of its own keeps the deliveries above within one session's request rate.
  const rootPath = testInfo.outputPath("virtuoso");
  await mkdir(rootPath, { recursive: true });
  await writeFile(
    join(rootPath, "top.scs"),
    [
      "simulator lang=spectre",
      'include "/pdk/tsmc28/models/spectre/toplevel.scs" section=tt',
      'include "models.scs"',
      "parameters wn=1u",
      "subckt inv (in out vdd vss)",
      "M1 (out in vdd vdd) pch_mac w=2u l=30n",
      "M0 (out in vss vss) nch_mac w=wn l=30n",
      "M2 (out in vss vss) nlocal w=1u l=30n",
      "ends inv",
      "tran tran step=10p stop=10n",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(rootPath, "models.scs"),
    "simulator lang=spectre\nmodel nlocal bsim3v3 type=n\n",
  );
  const { tool } = await openFileTask(
    context,
    baseURL!,
    testInfo.outputPath("legacy-connector.json"),
  );
  const deliver = (modelTypes?: Record<string, string>) =>
    tool("import_file", {
      action: "open-local",
      rootPath,
      entryPath: "top.scs",
      ...(modelTypes ? { modelTypes } : {}),
    });
  // Untyped, the foundry's MOS come in as calls of their masters, and the
  // finding says how to draw them as devices (#2294); nothing is refused.
  const untyped = await deliver();
  expect(untyped, JSON.stringify(untyped.error)).toMatchObject({
    ok: true,
    delivery: {
      disposition: "opened",
      source: {
        diagnostics: expect.arrayContaining([
          expect.objectContaining({
            code: "SPICE_IMPORT_EXTERNAL_CALLS",
            message: expect.stringContaining("modelTypes"),
          }),
        ]),
      },
    },
  });
  // The same files with the types the finding asked for: another copy, in
  // a tab of its own, not the untyped one handed back (#2377).
  const typed = await deliver({ nch_mac: "nmos", pch_mac: "pmos" });
  expect(typed, JSON.stringify(typed.error)).toMatchObject({
    ok: true,
    importCoverage: {
      total: 12,
      complete: true,
      counts: { instance: 3, definition: 2, declaration: 4, preserved: 3 },
      unresolved: [],
      refused: [],
    },
    delivery: {
      disposition: "opened",
      source: {
        version: untyped.delivery.source.version,
        format: "spectre",
        files: [{ path: "top.scs" }, { path: "models.scs" }],
        diagnostics: expect.arrayContaining([
          expect.objectContaining({ code: "SPICE_SOURCE_INCLUDE_EXTERNAL" }),
          expect.objectContaining({ code: "LOCAL_MODEL_TYPES_GIVEN" }),
          expect.objectContaining({ code: "SPICE_CONVERSION_MODEL_EXTERNAL" }),
        ]),
      },
    },
  });
  expect(typed.delivery.workspaceId).not.toBe(untyped.delivery.workspaceId);
  // The same types, however spelled, find that copy again.
  const again = await deliver({ PCH_MAC: "pmos", NCH_MAC: "nmos" });
  expect(again, JSON.stringify(again.error)).toMatchObject({
    ok: true,
    delivery: {
      disposition: "reused",
      workspaceId: typed.delivery.workspaceId,
    },
  });
  // What the review leaves out is named, and the drawing still gets a verdict.
  const review = await tool("review_delivery", {});
  expect(review, JSON.stringify(review)).toMatchObject({
    ok: true,
    delivery: { source: { version: typed.delivery.source.version } },
    comparison: {
      status: "equal",
      notes: expect.arrayContaining([
        "Reference coverage: 12 statements: 3 instance, 2 definition, 4 declaration, 3 preserved",
        expect.stringMatching(/^Includes not read: .*toplevel\.scs/u),
        expect.stringMatching(/^Parameters not compared: wn/u),
        expect.stringMatching(/^Statements not compared: .*tran/u),
        expect.stringContaining("bsim3v3 model nlocal"),
      ]),
    },
  });
  await writeFile(
    join(rootPath, "refused.scs"),
    "simulator lang=spectre\nR1 (a A) resistor r=1k\n",
  );
  expect(
    await tool("import_file", {
      action: "open-local",
      rootPath,
      entryPath: "refused.scs",
    }),
  ).toMatchObject({
    ok: false,
    error: { code: "FILE_IMPORT_FAILED" },
    importCoverage: {
      complete: false,
      counts: { refused: 1 },
      refused: [{ path: "refused.scs", line: 2 }],
    },
  });
  await tool("disconnect", {});
});

test("stages and reviews undrawn RNL library bodies with the same statement coverage", async ({
  context,
  baseURL,
}, testInfo) => {
  const rootPath = testInfo.outputPath("rnl-library");
  await mkdir(rootPath, { recursive: true });
  await writeFile(
    join(rootPath, "top.sp"),
    [
      "* Library coverage",
      '* @RNL(type="header") { @VERSION("0.4"); @USE-PACKAGE(name="rnl-std-all", version="0.4") }',
      ".subckt hidden A B",
      "L1 A B 1u",
      "K1 L1 L9 0.5",
      ".ends hidden",
      ".subckt dut IN OUT",
      "X1 IN OUT hidden",
      "* @RNL {",
      '* #X1 @PLACE(0, 0) => @ORIENT("R0")',
      "* }",
      ".ends dut",
      ".end",
      "",
    ].join("\n"),
  );
  const { tool } = await openFileTask(
    context,
    baseURL!,
    testInfo.outputPath("connector.json"),
  );
  const receipt = await tool("import_file", {
    action: "open-local",
    rootPath,
    entryPath: "top.sp",
  });
  expect(receipt).toMatchObject({
    ok: true,
    delivery: { source: { format: "rnl" } },
    importCoverage: {
      total: 8,
      counts: { instance: 2, definition: 5, preserved: 1, unresolved: 0 },
      unresolved: [],
    },
  });
  expect(await tool("review_delivery", {})).toMatchObject({
    ok: true,
    comparison: {
      notes: expect.arrayContaining([
        "Reference coverage: 8 statements: 2 instance, 5 definition, 1 preserved",
      ]),
    },
  });
  await tool("disconnect", {});
});

test("stages once when an older relay or editor rejects coverage negotiation", async ({
  page,
  baseURL,
}, testInfo) => {
  const rootPath = testInfo.outputPath("older-file-contract");
  await mkdir(rootPath, { recursive: true });
  const staged: Extract<AgentFileResourceRequest, { operation: "stage" }>[] =
    [];
  const client = new AgentSessionClient({
    http: new AgentHttpClient({
      baseUrl: baseURL!,
      fetch: async (input, init) => {
        if (
          String(input).endsWith("/files") &&
          typeof init?.body === "string"
        ) {
          const request = JSON.parse(init.body) as AgentFileResourceRequest;
          if (request.operation === "stage") {
            staged.push(request);
            // Only the older peer's contract rejection is scripted. The
            // fallback runs through the live editor's real File Resource.
            if (request.includeImportCoverage) {
              if (request.entryPath === "older-relay.sp")
                return Response.json(
                  {
                    ok: false,
                    error: {
                      code: "FILE_CONTENT_INVALID",
                      message:
                        "File Resource request does not match its strict schema",
                    },
                  },
                  { status: 400 },
                );
              return Response.json({
                apiVersion: request.apiVersion,
                requestId: request.requestId,
                operation: "error",
                ok: false,
                error: {
                  code: "FILE_REQUEST_INVALID",
                  message:
                    "The File request does not match the current contract",
                },
              });
            }
          }
        }
        return fetch(input, init);
      },
    }),
  });
  const { handler } = assembleServer(
    {
      apiBaseUrl: baseURL!,
      connectorPath: testInfo.outputPath("connector.json"),
    },
    { client },
  );
  const tool = async (name: string, args: object) => {
    const result = await handler.callTool(name, args);
    return JSON.parse(result.content[0]!.text!);
  };
  await openEditor(page);
  await page.getByTestId("open-agent").click();
  const claim = await readAgentClaim(page.getByTestId("connect-agent-panel"));
  expect(await tool("connect", claim)).toMatchObject({ ok: true });
  for (const entryPath of ["older-relay.sp", "older-editor.sp"]) {
    await writeFile(join(rootPath, entryPath), "* fallback\nR1 a 0 1k\n.end\n");
    const receipt = await tool("import_file", {
      action: "open-local",
      rootPath,
      entryPath,
    });
    expect(receipt).toMatchObject({
      ok: true,
      delivery: { disposition: "opened" },
    });
    expect(receipt).not.toHaveProperty("importCoverage");
    const requests = staged.filter(
      (request) => request.entryPath === entryPath,
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ includeImportCoverage: true });
    expect(requests[1]).not.toHaveProperty("includeImportCoverage");
    expect(requests[1]?.requestId).not.toBe(requests[0]?.requestId);
  }
  await tool("disconnect", {});
});

test("keeps Canvas and source RNL copies distinct across recovery", async ({
  context,
  baseURL,
  accountName: _accountName,
}, testInfo) => {
  const rootPath = testInfo.outputPath("source");
  const entryPath = "cell.scs";
  await mkdir(rootPath, { recursive: true });
  await writeFile(
    join(rootPath, entryPath),
    [
      "// legacy connector source",
      '// @RNL(type="header") { @VERSION("0.4");',
      '// @USE-PACKAGE(name="rnl-std-all", version="0.4"); }',
      "simulator lang=spectre",
      "subckt dut (IN OUT)",
      "R1 (IN OUT) resistor r=1k",
      "// @RNL {",
      '// #R1 @SET-SYMBOL $RESISTOR => @PLACE(0, 0) => @ORIENT("R0");',
      '// &IN @WIRE(mode="straight") {#R1:1 (0,10)};',
      '// &OUT @WIRE(mode="straight") {#R1:2 (0,-10)};',
      "// }",
      "ends dut",
      "",
    ].join("\n"),
  );
  const { page, tool, sessionId } = await openFileTask(
    context,
    baseURL!,
    testInfo.outputPath("legacy-connector.json"),
  );
  const deliver = (rnlAppearance?: "canvas" | "source") =>
    tool("import_file", {
      action: "open-local",
      rootPath,
      entryPath,
      ...(rnlAppearance ? { rnlAppearance } : {}),
    });
  const native = await deliver();
  expect(native, JSON.stringify(native.error)).toMatchObject({
    ok: true,
    delivery: {
      disposition: "opened",
      source: { format: "rnl", version: expect.any(String) },
    },
  });
  const { source, workspaceId } = native.delivery;
  const faithful = await deliver("source");
  expect(faithful, JSON.stringify(faithful.error)).toMatchObject({
    ok: true,
    delivery: {
      disposition: "opened",
      source: { version: source.version },
    },
  });
  expect(faithful.delivery.workspaceId).not.toBe(workspaceId);
  await expect(deliver("canvas")).resolves.toMatchObject({
    ok: true,
    delivery: { disposition: "reused", workspaceId },
  });

  await page.reload();
  await expect(tool("open_canvas", {})).resolves.toMatchObject({
    ok: true,
    sessionId,
  });
  await expect(deliver("source")).resolves.toMatchObject({
    ok: true,
    delivery: {
      disposition: "reused",
      previousRevision: "recovered-snapshot",
      workspaceId: faithful.delivery.workspaceId,
      source: { version: source.version },
    },
  });
  await tool("disconnect", {});
});

test("opens and reuses only the Canvas authorized for each Agent task", async ({
  context,
  baseURL,
  request,
  accountName,
}, testInfo) => {
  const pages: Awaited<ReturnType<typeof context.newPage>>[] = [];
  // Read only the Web task branch of the actual handoff. The source tab's
  // Claim must stay unused when the caller wants a separate new task.
  const sourcePage = await context.newPage();
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openEditor(sourcePage);
  await sourcePage.getByTestId("open-agent").click();
  const copy = sourcePage.getByTestId("agent-copy-instructions");
  await copy.click();
  await expect(copy).toHaveAccessibleName("Connection setup copied");
  const taskTool = await sourcePage.evaluate(async () => {
    const handoff = await navigator.clipboard.readText();
    return /New Web task\? Use (\w+) and keep taskRef/u.exec(handoff)?.[1];
  });
  await sourcePage.close();
  if (taskTool !== "open_canvas") throw new Error("Missing Web task handoff");
  const launchBodies: string[] = [];
  const server = assembleServer({
    apiBaseUrl: baseURL!,
    connectorPath: testInfo.outputPath("legacy-connector.json"),
    openBrowser: async (url) => {
      const page = await context.newPage();
      pages.push(page);
      page.on("request", (incoming) => {
        if (
          incoming.url() === `${baseURL}/api/agent/editor-launch` &&
          incoming.isNavigationRequest()
        ) {
          const body = incoming.postData();
          if (body) launchBodies.push(body);
        }
      });
      await page.goto(url);
    },
  });
  const tool = async (name: string, args: unknown = {}) => {
    const result = await server.handler.callTool(name, args);
    const block = result.content[0];
    if (block?.type !== "text" || !block.text)
      throw new Error("Expected a tool receipt");
    return JSON.parse(block.text);
  };
  const processStatus = await tool("connection_status", { refresh: false });
  expect(processStatus.runtime.apiOrigin).toBe(baseURL);
  const { processId } = processStatus.runtime.update;
  const open = async (args: { taskRef?: string; newTask?: true } = {}) => {
    const count = pages.length;
    const opening = tool(taskTool, args);
    await Promise.race([
      expect.poll(() => pages.length, { timeout: 15_000 }).toBe(count + 1),
      opening.then((receipt) => {
        if (pages.length === count)
          throw new Error(
            `Canvas did not request a tab: ${JSON.stringify(receipt)}`,
          );
      }),
    ]);
    expect(
      await tool("connection_status", { refresh: false, update: true }),
    ).toMatchObject({
      runtime: { apiOrigin: baseURL, update: { processId } },
      update: { code: "LAUNCHER_ABSENT" },
    });
    await pages[count]!.getByRole("button", { name: allowOnce }).click();
    const receipt = await opening;
    expect(receipt).toMatchObject({
      ok: true,
      authorization: "active",
      projectRead: "ready",
      origin: new URL(pages[count]!.url()).origin,
      scopes: expect.arrayContaining(["circuit.snapshot"]),
      context: {
        projectId: expect.any(String),
        workspaceId: expect.any(String),
        documentId: "document-main",
        revision: 0,
        instanceCount: 0,
      },
    });
    if (accountName)
      await expect(pages[count]!.getByTestId("account-name")).toHaveText(
        accountName,
      );
    return receipt;
  };

  const first = await open();
  expect(first.taskRef).toBeTruthy();
  const replay = await request.post("/api/agent/editor-launch", {
    headers: {
      origin: baseURL!,
      "sec-fetch-mode": "same-origin",
      "sec-fetch-site": "same-origin",
      "content-type": "application/x-www-form-urlencoded",
    },
    data: launchBodies[0]!,
  });
  expect(replay.status()).toBe(409);
  expect(
    await tool("apply_actions", {
      taskRef: first.taskRef,
      actions: [
        {
          kind: "place-component",
          symbol: "resistor",
          reference: "R1",
          position: { x: 200, y: 200 },
        },
      ],
    }),
  ).toMatchObject({ ok: true, applied: true });

  const second = await open({ newTask: true });
  expect(second.sessionId).not.toBe(first.sessionId);
  await pages[0]!.reload();
  const reused = await tool("open_canvas", { taskRef: first.taskRef });
  expect(reused.ok, JSON.stringify(reused.error)).toBe(true);
  expect(reused).toMatchObject({
    ok: true,
    browser: "reused",
    sessionId: first.sessionId,
    context: { instanceCount: 1 },
  });
  expect(pages).toHaveLength(2);
  expect(await tool("get_context", { taskRef: second.taskRef })).toMatchObject({
    instanceCount: 0,
  });
  expect(await tool("get_context")).toMatchObject({
    ok: false,
    error: { code: "CANVAS_TASK_REQUIRED" },
  });
  expect(
    await tool("get_context", { taskRef: crypto.randomUUID() }),
  ).toMatchObject({
    ok: false,
    error: { code: "CANVAS_TASK_NOT_FOUND" },
  });

  await pages[1]!.getByTestId("open-agent").click();
  await expect(
    pages[1]!.getByTestId("agent-adapter-installation"),
  ).toContainText(processId);
  for (const { taskRef, sessionId } of [first, second]) {
    expect(
      await tool("connection_status", { taskRef, update: true }),
    ).toMatchObject({
      sessionId,
      taskRef,
      taskState: "ready",
      runtime: { apiOrigin: baseURL, update: { processId } },
      update: { code: "LAUNCHER_ABSENT" },
    });
  }
  await pages[1]!.getByTestId("agent-pause").click();
  await expect(pages[1]!.getByTestId("agent-resume")).toBeVisible();
  expect(await tool("open_canvas", { taskRef: second.taskRef })).toMatchObject({
    ok: false,
    authorization: "paused",
    error: { code: "SESSION_PAUSED" },
  });
  expect(pages).toHaveLength(2);
  await pages[1]!.getByTestId("agent-resume").click();
  await expect(pages[1]!.getByTestId("open-agent")).toHaveAttribute(
    "data-connection",
    "live",
  );

  const closed = pages[0]!.waitForEvent("close");
  await pages[0]!.close({ runBeforeUnload: true });
  await closed;
  const reopened = await open({ taskRef: first.taskRef });
  expect(reopened.taskRef).toBe(first.taskRef);
  expect(reopened.sessionId).not.toBe(first.sessionId);
  expect(reopened.recovery).toBe("previous-project-unconfirmed");
  expect(await tool("disconnect", { taskRef: reopened.taskRef })).toMatchObject(
    {
      ok: true,
      taskRef: reopened.taskRef,
      ended: "task",
      deviceTrust: "unchanged",
      connector: "forgotten",
    },
  );
  expect(await tool("open_canvas", { taskRef: first.taskRef })).toMatchObject({
    ok: false,
    error: { code: "SESSION_REVOKED" },
  });
  await pages[1]!.getByTestId("agent-revoke").click();
  // Every call on the task after the revocation says so, even one that fails
  // before it reaches the relay: none asks for a Claim or blames the relay.
  await expect
    .poll(
      async () =>
        (
          await tool("import_file", {
            taskRef: second.taskRef,
            action: "open-local",
            rootPath: ".",
            entryPath: "missing.sp",
          })
        ).error?.code,
    )
    .toBe("SESSION_REVOKED");
  expect(await tool("get_context", { taskRef: second.taskRef })).toMatchObject({
    ok: false,
    error: { code: "SESSION_REVOKED" },
  });
  expect(await tool("open_canvas", { taskRef: second.taskRef })).toMatchObject({
    ok: false,
    authorization: "revoked",
    error: {
      code: "SESSION_REVOKED",
      message: expect.stringContaining("open_canvas({newTask:true})"),
    },
  });
  expect(pages).toHaveLength(3);
});

test("confirms a review copy delivered into a tab paired by Claim", async ({
  page,
  baseURL,
}, testInfo) => {
  const rootPath = testInfo.outputPath("claim-source");
  const { entryPath, packagePath, packageText } =
    await prepareReviewSource(rootPath);
  await writeFile(packagePath, packageText);
  await openEditor(page);
  await page.getByTestId("open-agent").click();
  const message = page
    .getByTestId("connect-agent-panel")
    .getByTestId("agent-copy-text");
  await expect
    .poll(async () => /^Claim: .+$/mu.test(await message.inputValue()), {
      timeout: 30_000,
    })
    .toBe(true);
  const claim = JSON.parse(
    /^Claim: (.+)$/mu.exec(await message.inputValue())![1]!,
  ) as { claimCode: string };
  const server = assembleServer({
    apiBaseUrl: baseURL!,
    connectorPath: testInfo.outputPath("claim-connector.json"),
  });
  const tool = async (name: string, args: object) => {
    const result = await server.handler.callTool(name, args);
    const block = result.content[0];
    if (block?.type !== "text" || !block.text)
      throw new Error("Expected a tool receipt");
    return JSON.parse(block.text);
  };
  expect(await tool("connect", claim)).toMatchObject({ ok: true });
  const loaded = await tool("import_file", {
    action: "open-local",
    rootPath,
    entryPath,
  });
  expect(loaded, JSON.stringify(loaded.error)).toMatchObject({ ok: true });
  // Canvas, not the kind of pairing, decides that this tab holds a delivery.
  const review = await tool("review_delivery", {});
  expect(review, JSON.stringify(review.error)).toMatchObject({
    ok: true,
    delivery: {
      workspaceId: loaded.delivery.workspaceId,
      source: { entryPath, version: loaded.delivery.source.version },
    },
    comparison: { status: "equal" },
  });
  expect(review.taskRef).toBeUndefined();
  await tool("disconnect", {});
});

test("opens an older adapter's one-time approval as a new task with the device proof", async ({
  context,
  baseURL,
}, testInfo) => {
  const pages: Page[] = [];
  const server = assembleServer({
    apiBaseUrl: baseURL!,
    connectorPath: testInfo.outputPath("connector.json"),
    openBrowser: async (url) => {
      const page = await context.newPage();
      pages.push(page);
      await page.addInitScript(() => {
        if (location.pathname === "/api/agent/editor-launch")
          Reflect.deleteProperty(AbortSignal, "timeout");
      });
      // Remembering is offered only to a signed-in account.
      await signIn(page, sessionUser());
      await page.goto(url);
    },
  });
  const tool = async (name: string, args: object) => {
    const result = await server.handler.callTool(name, args);
    const block = result.content[0];
    if (block?.type !== "text" || !block.text)
      throw new Error("Expected a tool receipt");
    return JSON.parse(block.text);
  };
  const open = async (args: object) => {
    const count = pages.length;
    const opening = tool("open_canvas", args);
    await expect.poll(() => pages.length).toBe(count + 1);
    const page = pages[count]!;
    await expect(
      page.getByText("Signed in to Canvas as Member."),
    ).toBeVisible();
    const trust = await page
      .getByRole("button", { name: "Allow and remember this device" })
      .count();
    // The editor reads the account the dev server really has.
    await page.unroute("**/api/auth/me");
    await page
      .getByRole("button", {
        name: trust ? "Only this time" : "Allow this time",
      })
      .click();
    return { receipt: await opening, trust };
  };
  // This installation proves itself, so remembering it leads the page.
  const usual = await open({});
  expect(usual.trust).toBe(1);
  expect(usual.receipt).toMatchObject({ ok: true, projectRead: "ready" });
  // An older adapter's approval:"once" opens a new task as {} does, so its
  // launch proves the installation too.
  const once = await open({ approval: "once" });
  expect(once.trust).toBe(1);
  expect(once.receipt).toMatchObject({
    ok: true,
    authorization: "active",
    projectRead: "ready",
  });
  // Neither task was opened by a trusted device.
  expect(usual.receipt.trusted).toBeUndefined();
  expect(once.receipt.trusted).toBeUndefined();
  for (const { receipt } of [usual, once])
    await tool("disconnect", { taskRef: receipt.taskRef });
});

test("keeps one approval page through the Agent's retries while it stays open (#2828)", async ({
  context,
  baseURL,
}, testInfo) => {
  test.setTimeout(150_000);
  const pages: { page: Page; openedAt: number }[] = [];
  let renewals = 0;
  const server = assembleServer({
    apiBaseUrl: baseURL!,
    connectorPath: testInfo.outputPath("connector.json"),
    openBrowser: async (url) => {
      const page = await context.newPage();
      pages.push({ page, openedAt: Date.now() });
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === BROWSER_LAUNCH_RENEWAL_PATH)
          renewals++;
      });
      await page.goto(url);
    },
  });
  const tool = async (args: object) => {
    const result = await server.handler.callTool("open_canvas", args);
    const block = result.content[0];
    if (block?.type !== "text" || !block.text)
      throw new Error("Expected a tool receipt");
    return JSON.parse(block.text);
  };
  const pending = await tool({});
  expect(pending).toMatchObject({
    ok: false,
    task: "new",
    error: { code: "CANVAS_APPROVAL_PENDING" },
  });
  const { taskRef } = pending;
  // The test relay's launch clock runs 5 times faster: 40 s are the page's
  // 3 min 20 s, so this retry runs past the 3 minutes a launch lives
  // unrenewed, and 60 s are its 5 minutes.
  const [{ page, openedAt }] = pages as [(typeof pages)[number]];
  await page.waitForTimeout(Math.max(0, openedAt + 40_000 - Date.now()));
  expect(await tool({ taskRef })).toMatchObject({
    ok: false,
    error: { code: "CANVAS_APPROVAL_PENDING" },
  });
  await page.waitForTimeout(Math.max(0, openedAt + 60_000 - Date.now()));
  // The page kept its launch alive, every 6 s on the test relay's clock.
  if (new URL(baseURL!).hostname === "127.0.0.1")
    expect(renewals).toBeGreaterThanOrEqual(5);
  const retry = tool({ taskRef });
  await page.getByRole("button", { name: allowOnce }).click();
  expect(await retry).toMatchObject({
    ok: true,
    taskRef,
    projectRead: "ready",
  });
  expect(pages).toHaveLength(1);
  await server.handler.callTool("disconnect", { taskRef });
});

test("reuses the Agent's Canvas tab and resumes it from another MCP process (#2829)", async ({
  context,
  baseURL,
}, testInfo) => {
  const pages: Page[] = [];
  const mcpProcess = () => {
    const server = assembleServer({
      apiBaseUrl: baseURL!,
      connectorPath: testInfo.outputPath("connector.json"),
      openBrowser: async (url) => {
        const page = await context.newPage();
        pages.push(page);
        await page.goto(url);
      },
    });
    const tool = async (name: string, args: object) => {
      const result = await server.handler.callTool(name, args);
      const block = result.content[0];
      if (block?.type !== "text" || !block.text)
        throw new Error("Expected a tool receipt");
      return JSON.parse(block.text);
    };
    return { server, tool };
  };
  const first = mcpProcess();
  const opening = first.tool("open_canvas", {});
  await expect.poll(() => pages.length).toBe(1);
  await pages[0]!.getByRole("button", { name: allowOnce }).click();
  const opened = await opening;
  expect(opened).toMatchObject({ ok: true, task: "new" });
  const { taskRef, sessionId } = opened;
  expect(
    await first.tool("apply_actions", {
      taskRef,
      actions: [
        {
          kind: "place-component",
          symbol: "resistor",
          reference: "R1",
          position: { x: 200, y: 200 },
        },
      ],
    }),
  ).toMatchObject({ ok: true, applied: true });
  const live = {
    projectId: opened.context.projectId,
    instanceCount: 1,
    revision: expect.any(Number),
  };
  expect(await first.tool("open_canvas", {})).toMatchObject({
    ok: true,
    task: "reused",
    taskRef,
    sessionId,
    context: live,
  });

  // The conversation ends: its MCP process gives the task's lease back.
  first.server.toolSession.webTasks!.releaseSync();
  const next = mcpProcess();
  expect(await next.tool("open_canvas", {})).toMatchObject({
    ok: true,
    task: "resumed",
    taskRef,
    sessionId,
    context: live,
  });
  expect(await next.tool("get_context", { taskRef })).toMatchObject({
    instanceCount: 1,
  });
  expect(pages).toHaveLength(1);
  await next.tool("disconnect", { taskRef });
});

const newTask = "Ask the Agent to open a new Canvas task";
for (const failure of [
  {
    name: "occupied tab",
    occupied: true,
    reply: { status: 409 },
    approvalRequests: 0,
    message: "This tab already contains Canvas session data",
    recovery: newTask,
  },
  {
    name: "approval conflict",
    occupied: false,
    reply: { status: 409 },
    approvalRequests: 1,
    message: "This request expired or was already used",
    recovery: "Ask the Agent to open Canvas again",
  },
  {
    name: "refused approval",
    occupied: false,
    reply: { status: 500 },
    approvalRequests: 1,
    message: "Canvas could not approve this request",
    recovery: newTask,
  },
  {
    name: "interrupted approval request",
    occupied: false,
    reply: null,
    approvalRequests: 1,
    message: "The approval request failed",
    recovery: newTask,
  },
  {
    name: "failed handoff after approval",
    occupied: false,
    reply: { status: 200 },
    approvalRequests: 1,
    message: "This tab could not open the editor",
    recovery: newTask,
  },
]) {
  test(`gives a Canvas approval recovery step for ${failure.name}`, async ({
    context,
    baseURL,
  }, testInfo) => {
    const page = await context.newPage();
    if (failure.occupied) {
      await page.addInitScript(() => {
        if (location.pathname === "/api/agent/editor-launch")
          sessionStorage.setItem("occupied-canvas-tab", "existing data");
      });
    }
    let approvalRequests = 0;
    await page.route("**/api/agent/editor-launch", (route) => {
      const fields = new URLSearchParams(route.request().postData() ?? "");
      // The relay answers the page's own check of device trust; each case
      // fails only the approval the user clicks.
      if (
        route.request().isNavigationRequest() ||
        fields.get("approval") === "auto"
      )
        return route.fallback();
      approvalRequests++;
      if (!failure.reply) return route.abort();
      if (failure.reply.status === 200) {
        return route.fulfill({
          status: 200,
          json: {
            version: 1,
            sessionId: fields.get("sessionId"),
            editorSecret: "incomplete-recovery-record",
          },
        });
      }
      return route.fulfill(failure.reply);
    });
    const server = assembleServer({
      apiBaseUrl: baseURL!,
      connectorPath: testInfo.outputPath("connector.json"),
      openBrowser: async (url) => {
        await page.goto(url);
      },
    });
    const opening = server.handler.callTool("open_canvas", {});

    const allow = page.getByRole("button", { name: allowOnce });
    await expect(allow).toBeVisible();
    await allow.click();
    const notice = page
      .getByRole("status")
      .filter({ hasText: failure.message });
    await expect(notice).toContainText(failure.recovery);
    // The page explains in words; it never shows an HTTP status.
    await expect(notice).not.toContainText(/HTTP|\b\d{3}\b/u);
    await expect(allow).toBeEnabled();
    expect(approvalRequests).toBe(failure.approvalRequests);
    if (failure.occupied) {
      expect(
        await page.evaluate(() =>
          sessionStorage.getItem("occupied-canvas-tab"),
        ),
      ).toBe("existing data");
    }
    await opening;
  });
}

/** Open a launch prompt for a task whose installation proves itself. */
async function openTrustPrompt(
  context: BrowserContext,
  apiBaseUrl: string,
  connectorPath: string,
  prepare: (page: Page) => Promise<void>,
) {
  const page = await context.newPage();
  await prepare(page);
  const server = assembleServer({
    apiBaseUrl,
    connectorPath,
    openBrowser: async (url) => {
      await page.goto(url);
    },
  });
  const call = async (name: string, args: object) => {
    const result = await server.handler.callTool(name, args);
    const block = result.content[0];
    if (block?.type !== "text" || !block.text)
      throw new Error("Expected a tool receipt");
    return JSON.parse(block.text);
  };
  return { page, opening: call("open_canvas", {}), call };
}

// The task-limit and unavailable-trust wording is covered by the prompt's
// automatic attempt in worker/agent-session.test.ts; these need a real click.
for (const refusal of [
  {
    name: "the account's device limit",
    reply: { status: 409, json: { ok: false, reason: "device-limit" } },
    words:
      "This account already has the maximum number of trusted devices. To trust this one, revoke a device in Account › Settings › Agent access.",
  },
  {
    name: "an unverified device",
    reply: { status: 403 },
    words: "Canvas could not verify this device for this account.",
  },
]) {
  test(`explains remembering refused by ${refusal.name}, and still allows the task`, async ({
    context,
    baseURL,
  }, testInfo) => {
    const { page, opening, call } = await openTrustPrompt(
      context,
      baseURL!,
      testInfo.outputPath("connector.json"),
      async (tab) => {
        await signIn(tab, sessionUser());
        await tab.route("**/api/agent/editor-launch", (route) => {
          const approval = new URLSearchParams(
            route.request().postData() ?? "",
          ).get("approval");
          if (route.request().isNavigationRequest() || approval === "once")
            return route.fallback();
          return route.fulfill(
            approval === "trust" ? refusal.reply : { status: 403 },
          );
        });
      },
    );
    const trust = page.getByRole("button", {
      name: "Allow and remember this device",
    });
    await expect(trust).toBeEnabled();
    // The primary choice asks the relay to remember the device.
    await trust.click();
    const notice = page.getByRole("status").filter({ hasText: refusal.words });
    await expect(notice).toContainText(
      "You can still allow access for this task.",
    );
    await expect(notice).not.toContainText(/HTTP|\b\d{3}\b/u);
    await page.unroute("**/api/auth/me");
    await page.getByRole("button", { name: "Only this time" }).click();
    const receipt = await opening;
    expect(receipt).toMatchObject({ ok: true, projectRead: "ready" });
    await call("disconnect", { taskRef: receipt.taskRef });
  });
}

test("asks a signed-out person to sign in in a new tab, then offers to remember the device on return", async ({
  context,
  baseURL,
}, testInfo) => {
  let user: ReturnType<typeof sessionUser> | null = null;
  const { page, opening, call } = await openTrustPrompt(
    context,
    baseURL!,
    testInfo.outputPath("connector.json"),
    async (tab) => {
      await tab.route("**/api/auth/me", (route) =>
        route.fulfill({ json: { user } }),
      );
    },
  );
  await expect(page.getByText("Not signed in to Canvas.")).toBeVisible();
  const trust = page.getByRole("button", {
    name: "Allow and remember this device",
  });
  await expect(trust).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Allow this time" }),
  ).toBeVisible();
  await expect(
    page.getByText("Sign in to Canvas to remember this device."),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Sign in with Google" }),
  ).toHaveAttribute("target", "_blank");
  // Sign-in runs in its own tab, so this one keeps its one-use launch.
  await context.route("**/api/auth/github/start*", (route) =>
    route.fulfill({ contentType: "text/html", body: "<title>Sign in</title>" }),
  );
  const [signInTab] = await Promise.all([
    context.waitForEvent("page"),
    page.getByRole("link", { name: "Sign in with GitHub" }).click(),
  ]);
  await signInTab.waitForLoadState();
  expect(new URL(signInTab.url()).searchParams.get("return")).toBe("/");
  expect(new URL(page.url()).pathname).toBe("/api/agent/editor-launch");
  user = sessionUser();
  await signInTab.close();
  // A headless tab never loses focus; send the event a return would.
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(trust).toBeVisible();
  await expect(page.getByText("Signed in to Canvas as Member.")).toBeVisible();
  await page.unroute("**/api/auth/me");
  await page.getByRole("button", { name: "Only this time" }).click();
  const receipt = await opening;
  expect(receipt).toMatchObject({ ok: true, projectRead: "ready" });
  await call("disconnect", { taskRef: receipt.taskRef });
});
