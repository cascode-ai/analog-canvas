import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { deflateRawSync } from "node:zlib";
import type { Plugin } from "vite";

// Device definitions repeat terminal and parameter records across every
// master. Keep the complete catalogue available synchronously for placement
// without parsing hundreds of KiB of repeated object literals as JavaScript.
export function compactProcessDevices(): Plugin {
  const suffix = ".canvas-devices.js";
  return {
    name: "compact-process-devices",
    apply: "build",
    enforce: "pre",
    resolveId(source, importer) {
      if (
        importer
          ?.replaceAll("\\", "/")
          .match(
            /\/packages\/devices\/(?:src|dist)\/processes\/catalog\.generated\.[jt]s$/u,
          ) &&
        /^\.\/installed\/devices\/[a-z0-9_]+\/devices\.json$/u.test(source)
      )
        return resolve(dirname(importer), source) + suffix;
    },
    load(id) {
      if (!id.endsWith(suffix)) return;
      const path = id.slice(0, -suffix.length);
      this.addWatchFile(path);
      const json = JSON.stringify(JSON.parse(readFileSync(path, "utf8")));
      const packed = deflateRawSync(json, { level: 9 }).toString("base64");
      return [
        'import { inflateSync, strFromU8 } from "fflate";',
        'const data = Uint8Array.from(atob("' +
          packed +
          '"), c => c.charCodeAt(0));',
        "export default JSON.parse(strFromU8(inflateSync(data)));",
      ].join("\n");
    },
  };
}
