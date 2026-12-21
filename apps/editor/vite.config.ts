import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { localNetlistConversion } from "./dev/netlist-conversion";
import { localAgentRelay } from "./dev/agent-relay";
import { localSimulation } from "./dev/local-simulation.js";
import { localReplica } from "./dev/local-replica";
import { editorPreload } from "./build/editor-preload";
import { usagePolicyShell } from "./build/usage-policy-shell";
import { galleryEarlyFetch } from "./build/gallery-early-fetch";
import { compactProcessDevices } from "./build/process-devices";
import { processNotices } from "./build/process-notices";
import { lockedCanvasPackage } from "./build/rnl-canvas-package";

function isolateDevDependencyCache(): Plugin {
  return {
    name: "isolate-dev-dependency-cache",
    apply: "serve",
    config(config) {
      // A test server must not replace a running editor's optimized modules.
      // Mixing its cached eager imports with new lazy imports duplicates
      // CodeMirror's state classes and crashes Properties on selection.
      const port = config.server?.port ?? 5173;
      return {
        cacheDir: `node_modules/.vite/dev-${port}`,
        // Keep the cache owner unambiguous instead of silently changing ports.
        server: { strictPort: true },
      };
    },
  };
}

function versionStaticServiceWorker(): Plugin {
  // The browser-test build writes elsewhere (build:e2e), so follow outDir.
  let outDir = "";
  return {
    name: "version-static-service-worker",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    async writeBundle() {
      const indexPath = resolve(outDir, "index.html");
      const workerPath = resolve(outDir, "sw.js");
      const index = await readFile(indexPath);
      const buildId = createHash("sha256")
        .update(index)
        .digest("hex")
        .slice(0, 12);
      const worker = await readFile(workerPath, "utf8");
      if (!worker.includes("__ICM_BUILD_ID__")) {
        throw new Error("Static service worker cache placeholder is missing");
      }
      await writeFile(workerPath, worker.replace("__ICM_BUILD_ID__", buildId));
    },
  };
}

export default defineConfig({
  // The Worker serves the editor from a domain root, so assets are absolute.
  base: "/",
  // Share the small Gallery helpers without pulling in React. The development
  // test build preserves harness exports, which precludes this grouping.
  build:
    process.env.NODE_ENV === "production"
      ? {
          rolldownOptions: {
            output: {
              codeSplitting: {
                groups: [
                  {
                    name: "gallery-interactions",
                    test: /[/\\](?:gallery-contributors|components[/\\](?:dismiss-details|gallery-reading-entry|portfolio-visibility))\.ts$/u,
                    includeDependenciesRecursively: false,
                  },
                  // The taxonomy view with its first-paint reader, not a
                  // request of its own.
                  {
                    name: "gallery-taxonomy",
                    test: /[/\\]gallery-taxonomy(?:-view\.json|\.ts)$/u,
                    includeDependenciesRecursively: false,
                  },
                  {
                    // The concept choice and the tree's first-paint stand-in,
                    // shared by the wall and Review (#2751).
                    name: "gallery-concepts",
                    test: /[/\\](?:gallery-concept-selection\.ts|components[/\\]gallery-concept-tree\.tsx)$/u,
                    includeDependenciesRecursively: false,
                  },
                ],
              },
            },
          },
        }
      : {},

  // The rnl runtime's Worker awaits at its top level, so Workers bundle as
  // ES modules; every Worker here is a module Worker already.
  worker: { format: "es" },
  // Pre-bundling would rewrite the runtime's import.meta.url for its Worker
  // and WebAssembly; serve it as the package ships it.
  optimizeDeps: { exclude: ["@rich-netlist/runtime"] },
  plugins: [
    compactProcessDevices(),
    processNotices(),
    lockedCanvasPackage(),
    isolateDevDependencyCache(),
    react(),
    localAgentRelay(),
    localSimulation(process.env.ICM_SIMULATION_URL),
    localNetlistConversion(),
    // After the Agent relay, whose narrower /api/agent/ proxy must win.
    localReplica(),
    editorPreload(),
    usagePolicyShell(),
    galleryEarlyFetch(),
    versionStaticServiceWorker(),
  ],
});
