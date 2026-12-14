// Carry notice files beside an immutable, independently approved CLI kit.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const names = [
  "Apache-2.0.txt",
  "ngspice-46.tar.gz",
  "ngspice-osdi.tar.gz",
  "SKY130-NOTICE.txt",
  "ngspice-COPYING.txt",
  "ihp-sg13g2-NOTICE.txt",
];

function checked(file, expected) {
  if (!lstatSync(file).isFile())
    throw new Error("Expected regular file: " + file);
  const data = readFileSync(file);
  if (createHash("sha256").update(data).digest("hex") !== expected)
    throw new Error("Digest mismatch: " + file);
  return data;
}

function main([action, digest, index, destination, ...roots]) {
  const prepare = action === "prepare";
  if (
    !destination ||
    !(prepare ? roots.length === 4 : action === "verify" && roots.length === 0)
  )
    throw new Error(
      "Usage: canvas-operator.mjs prepare SHA256 INDEX DEST TOOL RUNTIME PRIVATE NOTICES | verify SHA256 INDEX DEST",
    );
  const inventory = JSON.parse(checked(index, digest));
  if (
    inventory.format !== 2 ||
    Object.keys(inventory.notices).length !== names.length ||
    !names.every((name) => Object.hasOwn(inventory.notices, name))
  )
    throw new Error("Invalid notice inventory");
  const output = join(destination, "third-party");
  const source = prepare ? roots[3] : output;
  if (!lstatSync(source).isDirectory())
    throw new Error("Expected notice directory");
  const notices = names.map((name) => [
    name,
    checked(join(source, name), inventory.notices[name]),
  ]);
  if (!prepare && readdirSync(source).length !== names.length)
    throw new Error("Unexpected notice file");
  const kit = join(destination, "kit");
  const tool = prepare ? roots[0] : join(kit, "tool");
  if (
    !lstatSync(tool).isDirectory() ||
    (!prepare && !lstatSync(kit).isDirectory())
  )
    throw new Error("Expected kit directories");
  const list = join(prepare ? tool : kit, "kit-manifest.json");
  const manifest = JSON.parse(checked(list, inventory.manifestSha256));
  const builder = join(tool, "canvas-kit.mjs");
  const pin = manifest.files.find(
    (item) => item.path === "tool/canvas-kit.mjs",
  );
  if (!pin) throw new Error("Missing builder pin");
  checked(builder, pin.sha256);
  if (prepare) {
    mkdirSync(destination, { mode: 0o700 });
    mkdirSync(output, { mode: 0o700 });
    for (const [name, data] of notices)
      writeFileSync(join(output, name), data, { mode: 0o600, flag: "wx" });
  }
  const inputs = prepare ? [list, ...roots.slice(0, 3)] : [];
  const result = spawnSync(
    process.execPath,
    [builder, action, inventory.manifestSha256, kit, ...inputs],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 4;
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = error.code === "ENOENT" ? 2 : 4;
}
