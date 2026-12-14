// A fresh process per headless batch. Only the prepared directory and
// verified SKY130 assets enter the simulator's in-memory filesystem.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

const [, , root, mount, mode, entry] = process.argv;
const asset = (name) => readFileSync(join(root, name));
const { default: init } = await import(
  pathToFileURL(join(root, "ngspice.mjs")).href
);
const wasm = new WebAssembly.Module(asset("ngspice.wasm"));
const { FS, callMain } = await init({
  print: console.log,
  printErr: console.error,
  instantiateWasm(imports, done) {
    const instance = new WebAssembly.Instance(wasm, imports);
    done(instance, wasm);
    return instance.exports;
  },
});
function put(path, bytes) {
  FS.mkdirTree(posix.dirname(path));
  FS.writeFile(path, bytes);
}
FS.writeFile(
  "/proc/meminfo",
  "MemTotal:        2097152 kB\nMemFree:         2097152 kB\nMemAvailable:    2097152 kB\n",
);
put("/usr/local/share/ngspice/scripts/spinit", asset("spinit"));
if (mode === "--version") {
  process.exitCode = callMain(["--version"]);
} else {
  const hashes = Object.create(null);
  for (const name of readdirSync(join(root, "models")))
    put("/models/" + name, asset("models/" + name));
  for (const name of readdirSync(".", {
    recursive: true,
    withFileTypes: true,
  })) {
    if (name.isDirectory()) continue;
    const file = join(name.parentPath, name.name);
    const bytes = readFileSync(file);
    const path = file.replaceAll("\\", "/");
    hashes[path] = createHash("sha256").update(bytes).digest("hex");
    if (path === mount) {
      FS.mkdirTree(posix.dirname("/work/" + path));
      FS.symlink("/models/sky130.lib.spice", "/work/" + path);
    } else put("/work/" + path, bytes);
  }
  writeFileSync(join(root, "receipt.json"), JSON.stringify(hashes));
  FS.chdir("/work");
  process.exitCode = callMain(["-b", entry]);
}
