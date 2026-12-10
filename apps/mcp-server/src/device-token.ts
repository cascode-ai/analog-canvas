import { spawn } from "node:child_process";
import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { constants } from "node:os";
import { delimiter, extname, join } from "node:path";
import type { Writable } from "node:stream";
import {
  DEVICE_TOKEN_CHALLENGE_PATH,
  DEVICE_TOKEN_PATH,
  deviceTokenProofText,
} from "@icm/agent-adapter/browser-launch";
import { resolveConfig } from "./operation-session.js";

const USAGE = `Usage: <launcher> --run [--account <display name or id>] -- <command> [arguments…]
       <launcher> --whoami [--account <display name or id>]`;

export interface DeviceTokenCommandOptions {
  env?: Record<string, string | undefined>;
  fetch?: typeof globalThis.fetch;
  /** Given, the command's output is piped here instead of inherited. */
  stdout?: Writable;
  stderr?: Writable;
}

type Account = { id: string; displayName: string; isOwner?: boolean };

class Refusal extends Error {
  constructor(
    message: string,
    readonly accounts?: Account[],
  ) {
    super(message);
  }
}

function parse(argv: readonly string[]) {
  const [flag, ...rest] = argv;
  if (flag !== "--run" && flag !== "--whoami") return null;
  let account: string | undefined;
  let at = 0;
  while (at < rest.length && rest[at] !== "--") {
    const value = rest[at + 1];
    if (rest[at] !== "--account" || value === undefined || value === "--")
      return null;
    if (account !== undefined) return null;
    account = value;
    at += 2;
  }
  const command = rest.slice(at + 1);
  if (
    flag === "--run"
      ? rest[at] !== "--" || command.length === 0
      : at < rest.length
  )
    return null;
  return { flag, account, command };
}

async function deviceKey(path: string) {
  try {
    const key = createPrivateKey(await readFile(path));
    if (key.asymmetricKeyType !== "ed25519")
      throw new Refusal(`The Canvas device key at ${path} is not Ed25519.`);
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Refusal(
      `This installation has no Canvas device key yet (${path}). Let the Agent open a Canvas task (open_canvas) and, signed in, choose "Allow and remember this device"; then run this again.`,
    );
  }
}

/**
 * Trade the device key for a token (#2832): a one-use challenge, signed
 * with the key beside the connector file, then the exchange itself.
 */
async function exchange(
  env: Record<string, string | undefined>,
  fetchLike: typeof globalThis.fetch,
  extra: { account?: string; issue?: false },
) {
  const config = resolveConfig(env);
  const origin = new URL(config.apiBaseUrl).origin;
  const key = await deviceKey(`${config.connectorPath}.device.pem`);
  const publicKey = createPublicKey(key).export({ format: "jwk" }).x!;
  const post = async (path: string, body: object) => {
    let response: Response;
    try {
      response = await fetchLike(origin + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (error) {
      throw new Refusal(
        `Could not reach ${origin}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const answer = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!response.ok || !answer)
      throw new Refusal(
        typeof answer?.message === "string"
          ? answer.message
          : `${origin} answered ${response.status}.`,
        Array.isArray(answer?.accounts)
          ? (answer.accounts as Account[])
          : undefined,
      );
    return answer;
  };
  const { challenge } = await post(DEVICE_TOKEN_CHALLENGE_PATH, { publicKey });
  const signature = sign(
    null,
    Buffer.from(deviceTokenProofText(origin, String(challenge))),
    key,
  ).toString("base64url");
  return post(DEVICE_TOKEN_PATH, {
    publicKey,
    challenge,
    signature,
    ...(extra.account === undefined ? {} : { account: extra.account }),
    ...(extra.issue === false ? { issue: false } : {}),
  });
}

const CMD_SPECIAL = /([()\][%!^"`<>&|;, *?])/gu;

/** A variable of a Windows environment, whose names ignore case. */
const windowsVariable = (env: Record<string, string>, name: string) =>
  Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];

/** The `.cmd` or `.bat` file Windows would run for `name`, if that is one. */
function windowsScript(name: string, env: Record<string, string>) {
  const extensions = extname(name)
    ? [""]
    : (windowsVariable(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";");
  const directories = /[\\/]/u.test(name)
    ? [""]
    : (windowsVariable(env, "PATH") ?? "").split(delimiter).filter(Boolean);
  for (const directory of directories)
    for (const extension of extensions) {
      const file = join(directory, name + extension);
      if (existsSync(file)) return /\.(?:cmd|bat)$/iu.test(file) ? file : null;
    }
  return null;
}

/** One argument quoted for cmd.exe, as cross-spawn quotes it. */
function cmdArgument(argument: string, doubled: boolean) {
  const quoted = `"${argument
    .replace(/(\\*)"/gu, '$1$1\\"')
    .replace(/(\\*)$/u, "$1$1")}"`.replace(CMD_SPECIAL, "^$1");
  return doubled ? quoted.replace(CMD_SPECIAL, "^$1") : quoted;
}

/**
 * What to spawn for the command. Windows starts a `.cmd` or `.bat` file,
 * such as `pnpm`, only through cmd.exe, so that runs there with each part
 * quoted; anything else starts directly.
 */
function startable(command: string[], env: Record<string, string>) {
  const [name, ...args] = command as [string, ...string[]];
  const script = process.platform === "win32" ? windowsScript(name, env) : null;
  if (!script) return { file: name, args, verbatim: false };
  // A node_modules/.bin shim hands its arguments through cmd once more.
  const doubled = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/iu.test(script);
  const line = [
    name.replace(CMD_SPECIAL, "^$1"),
    ...args.map((argument) => cmdArgument(argument, doubled)),
  ].join(" ");
  return {
    file: windowsVariable(env, "COMSPEC") ?? "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    verbatim: true,
  };
}

/** Run the command, its standard streams forwarded, and answer its exit code. */
function runCommand(
  command: string[],
  env: Record<string, string>,
  options: DeviceTokenCommandOptions,
  report: (line: string) => void,
): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    const piped = options.stdout !== undefined;
    const { file, args, verbatim } = startable(command, env);
    const child = spawn(file, args, {
      env,
      stdio: piped ? ["ignore", "pipe", "pipe"] : "inherit",
      windowsVerbatimArguments: verbatim,
    });
    if (piped) {
      child.stdout?.pipe(options.stdout!, { end: false });
      child.stderr?.pipe(options.stderr ?? options.stdout!, { end: false });
    }
    child.on("error", (error) => {
      report(`Could not start ${command[0]}: ${error.message}`);
      finish(1);
    });
    child.on("close", (code, signal) =>
      finish(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1)),
    );
  });
}

/**
 * `<launcher> --run [--account …] -- <command…>` runs a command with an
 * hour's token of the account that remembers this device in its
 * `ANALOG_CANVAS_TOKEN` alone; `--whoami` names the accounts and site. Never
 * prints the token. Answers the exit code: the command's, or 1.
 */
export async function deviceTokenCommand(
  argv: readonly string[],
  options: DeviceTokenCommandOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const parsed = parse(argv);
  if (!parsed) {
    stderr.write(`${USAGE}\n`);
    return 1;
  }
  const report = (line: string) =>
    stderr.write(`Analog Canvas ${parsed.flag}: ${line}\n`);
  try {
    const answer = await exchange(env, options.fetch ?? globalThis.fetch, {
      ...(parsed.account === undefined ? {} : { account: parsed.account }),
      ...(parsed.flag === "--whoami" ? { issue: false } : {}),
    });
    if (parsed.flag === "--whoami") {
      stdout.write(
        `${JSON.stringify({ origin: answer.origin, accounts: answer.accounts }, null, 2)}\n`,
      );
      return 0;
    }
    const childEnv: Record<string, string> = {};
    for (const [name, value] of Object.entries(env))
      if (value !== undefined) childEnv[name] = value;
    childEnv.ANALOG_CANVAS_TOKEN = String(answer.token);
    return await runCommand(parsed.command, childEnv, options, report);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    report(error.message);
    for (const account of error.accounts ?? [])
      stderr.write(`  ${account.displayName} (${account.id})\n`);
    return 1;
  }
}
