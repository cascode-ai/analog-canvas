// Provision local files without importing or executing any of the inputs.
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

const manifestName = "kit-manifest.json";
function checked(root, parts, digest) {
  let file = root;
  for (const part of parts) {
    file = join(file, part);
    if (lstatSync(file).isSymbolicLink())
      throw new Error("Link in kit path: " + file);
  }
  if (!lstatSync(file).isFile()) throw new Error("Expected a file: " + file);
  const bytes = readFileSync(file);
  if (createHash("sha256").update(bytes).digest("hex") !== digest)
    throw new Error("Digest mismatch: " + file);
  return bytes;
}

function verifyContents(root, listed, prefix = "") {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory())
      verifyContents(join(root, entry.name), listed, path + "/");
    else if (!entry.isFile() || !listed.has(path))
      throw new Error("Unexpected kit entry: " + path);
  }
}

function kit([action, digest, target, ...inputs]) {
  const prepare = action === "prepare";
  if (
    !target ||
    !(prepare ? inputs.length === 4 : action === "verify" && !inputs.length)
  )
    throw new Error(
      "Usage: canvas-kit.mjs prepare SHA256 DEST MANIFEST TOOL RUNTIME PRIVATE | verify SHA256 DEST",
    );
  const [manifest, tool, runtime, workspace] = inputs;
  const roots = new Map([
    ["tool", tool],
    ["runtime", runtime],
    ["private", workspace],
  ]);
  const bytes = checked(
    prepare ? manifest : target,
    prepare ? [] : [manifestName],
    digest,
  );
  const { format, files } = JSON.parse(bytes);
  if (format !== 1 || !Array.isArray(files) || !files.length)
    throw new Error("Invalid kit manifest");
  // Validate the entire small kit before creating a directory. Write only
  // these verified buffers, even if a supplier replaces a file afterwards.
  const seen = new Map();
  const approved = new Map();
  for (const { path, sha256 } of files) {
    const [group, ...parts] = path.split("/");
    if (
      !roots.has(group) ||
      !parts.length ||
      parts.some((s) => !/^\w[\w.-]*$/u.test(s) || s.endsWith("."))
    )
      throw new Error("Invalid or duplicate provision path: " + path);
    // A directory must have one spelling even on a case-sensitive host.
    let prefix = group;
    for (const [i, part] of parts.entries()) {
      prefix += "/" + part;
      const key = prefix.toLowerCase();
      const file = i === parts.length - 1;
      if (seen.has(key) && (file || seen.get(key) !== prefix))
        throw new Error("Conflicting provision path: " + path);
      seen.set(key, file ? null : prefix);
    }
    const data = prepare
      ? checked(roots.get(group), parts, sha256)
      : checked(target, [group, ...parts], sha256);
    approved.set(path, data);
  }
  approved.set(manifestName, bytes);
  if (prepare) {
    mkdirSync(target, { mode: 0o700 });
    for (const [path, data] of approved) {
      const output = join(target, path);
      mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
      writeFileSync(output, data, { flag: "wx", mode: 0o600 });
    }
  } else verifyContents(target, approved);
  console.log(JSON.stringify({ action, sha256: digest, files: files.length }));
}
try {
  kit(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = error.code === "ENOENT" ? 2 : 4;
}
