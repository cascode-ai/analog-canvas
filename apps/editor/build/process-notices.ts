import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";

const installed = resolve(
  import.meta.dirname,
  "../../../packages/devices/src/processes/installed",
);

// Preserve existing public notice links while giving every locked process,
// including new ones, the same entry point for attribution and source.
function notices() {
  const assets = new Map<string, Buffer>();
  const sections: Buffer[] = [];
  const pins: { id: string; version: string; sha256: string }[] = JSON.parse(
    readFileSync(resolve(installed, "releases.json"), "utf8"),
  );
  for (const { id, version, sha256 } of pins) {
    const folder = resolve(installed, "licenses", id);
    const { source } = JSON.parse(
      readFileSync(resolve(installed, "devices", id, "manifest.json"), "utf8"),
    );
    sections.push(
      Buffer.from([id + "@" + version, sha256, source, ""].join("\n")),
    );
    for (const name of readdirSync(folder).sort()) {
      const bytes = readFileSync(resolve(folder, name));
      sections.push(Buffer.from("\n" + name + "\n"), bytes, Buffer.from("\n"));
      if (
        (id === "sky130" && name === "SKY130-NOTICE.txt") ||
        (id === "sg13g2" && name === "ihp-sg13g2-NOTICE.txt")
      )
        assets.set("third-party/" + name, bytes);
    }
  }
  assets.set("third-party/processes.txt", Buffer.concat(sections));
  return assets;
}

export function processNotices(): Plugin {
  return {
    name: "process-notices",
    generateBundle() {
      for (const [fileName, source] of notices())
        this.emitFile({ type: "asset", fileName, source });
    },
    configureServer(server) {
      const files = notices();
      server.middlewares.use((req, res, next) => {
        const source = files.get(req.url?.slice(1) ?? "");
        if (!source) return next();
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end(source);
      });
    },
  };
}
