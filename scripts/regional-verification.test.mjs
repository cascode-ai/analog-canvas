import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { prepareVerification } from "./regional-verification.mjs";

async function candidate(dir) {
  const commit = "b".repeat(40),
    manifest = '{"schemaVersion":1}';
  const sha256 = createHash("sha256").update(manifest).digest("hex");
  const pointer = {
    commit,
    sha256,
    manifest: `/regional-release/${commit}/release.json`,
    attempt: "123-2",
  };
  await mkdir(join(dir, "regional-release", commit), { recursive: true });
  await writeFile(
    join(dir, "regional-release", commit, "release.json"),
    manifest,
  );
  await writeFile(
    join(dir, "regional-release/current.json"),
    JSON.stringify(pointer),
  );
  const output = join(dir, "proof.json");
  const options = {
    dist: dir,
    commit,
    attempt: "123-2",
    output,
    origin: "https://overseas.test",
    fetch: async () => Response.json(pointer),
  };
  return { commit, sha256, pointer, output, options };
}

it("only prepares proof for the exact candidate and currently served run attempt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "regional-proof-"));
  try {
    const { commit, sha256, pointer, output, options } = await candidate(dir);
    expect(await prepareVerification(options)).toBe(
      `${commit}/${sha256}/123-2.json`,
    );
    expect(JSON.parse(await readFile(output, "utf8"))).toEqual({
      schemaVersion: 1,
      commit,
      sha256,
      attempt: "123-2",
      verified: true,
    });
    await expect(
      prepareVerification({ ...options, attempt: "123-1" }),
    ).rejects.toThrow();
    await expect(
      prepareVerification({
        ...options,
        fetch: async () => Response.json({ ...pointer, attempt: "123-1" }),
      }),
    ).rejects.toThrow();
    await writeFile(
      join(dir, "regional-release", commit, "release.json"),
      "changed",
    );
    await expect(prepareVerification(options)).rejects.toThrow();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("waits for the edge to serve the new pointer, within its retries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "regional-proof-"));
  try {
    const { commit, sha256, pointer, output, options } = await candidate(dir);
    const previous = { ...pointer, commit: "a".repeat(40), attempt: "122-1" };
    let reads = 0;
    const lagging = (answers) => async () => {
      reads += 1;
      const answer = answers[Math.min(reads, answers.length) - 1];
      if (answer instanceof Error) throw answer;
      return Response.json(answer.body ?? null, {
        status: answer.status ?? 200,
      });
    };
    const retry = { retries: 3, retryDelayMs: 0 };
    expect(
      await prepareVerification({
        ...options,
        ...retry,
        fetch: lagging([
          { body: previous },
          { status: 404 },
          new TypeError("fetch failed"),
          { body: pointer },
        ]),
      }),
    ).toBe(`${commit}/${sha256}/123-2.json`);
    expect(reads).toBe(4);
    await rm(output);

    reads = 0;
    await expect(
      prepareVerification({
        ...options,
        ...retry,
        fetch: lagging([{ body: previous }]),
      }),
    ).rejects.toThrow("Overseas no longer serves the verified candidate");
    expect(reads).toBe(4);
    await expect(readFile(output)).rejects.toThrow("ENOENT");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
