import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The environment variables a repository script reads, newest name first. */
export const API_TOKEN_ENV = [
  "ANALOG_CANVAS_TOKEN",
  "ANALOG_CANVAS_OWNER_TOKEN",
];

/** Where a machine kept its API token before `ANALOG_CANVAS_TOKEN`. */
export const API_TOKEN_FILE = ".config/analog-canvas/owner-token";

/**
 * The account's API token for a repository script (#2831):
 * `ANALOG_CANVAS_TOKEN`, else the former `ANALOG_CANVAS_OWNER_TOKEN`, else
 * the per-machine file. Null when none holds one.
 */
export function apiToken(env = process.env, home = homedir()) {
  for (const name of API_TOKEN_ENV) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  const file = join(home, API_TOKEN_FILE);
  return (existsSync(file) ? readFileSync(file, "utf8").trim() : "") || null;
}

/**
 * What a script says when no API token is set: on a machine Canvas
 * remembers, the MCP launcher issues one for the run (#2832).
 */
export function missingApiToken(home = homedir()) {
  return `No API token. On a machine Canvas remembers, run the script through the MCP launcher: node ${join(home, ".analog-canvas", "mcp", "launcher.mjs")} --run -- node <script> …. Otherwise set ANALOG_CANVAS_TOKEN (or ANALOG_CANVAS_OWNER_TOKEN) or write it to ${join(home, API_TOKEN_FILE)}; create one under Account → Settings → Agent access.`;
}
