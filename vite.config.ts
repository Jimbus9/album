import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// SINGLE=1 builds one self-contained HTML file (for a preview page). The normal build is a static site with a service worker.
const single = process.env.SINGLE === "1";
/** Tells the service worker every file of this build, so one visit is enough to keep the whole of Album. */
function listFilesForOffline(): Plugin {
  return {
    name: "list-files-for-offline",
    apply: "build",
    writeBundle({ dir = "dist" }) {
      const files = readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((item) => item.isFile())
        .map((item) => join(item.parentPath, item.name).slice(join(dir, "/").length).replaceAll("\\", "/"))
        // Every browser that runs service workers takes .woff2, so the .woff copies aren't needed offline.
        .filter((file) => file !== "sw.js" && !file.endsWith(".woff"))
        .sort();
      const hash = createHash("sha256");
      for (const file of files) hash.update(file + "\n").update(readFileSync(join(dir, file)));
      const names = files.map((file) => (file === "index.html" ? "./" : "./" + file));
      const worker = join(dir, "sw.js");
      const text = readFileSync(worker, "utf8");
      const filled = text
        .replace('const VERSION = "dev";', "const VERSION = " + JSON.stringify(hash.digest("hex").slice(0, 16)) + ";")
        .replace('const FILES = ["./"];', "const FILES = " + JSON.stringify(names) + ";");
      if (filled.includes('VERSION = "dev"') || filled.includes('FILES = ["./"];')) throw new Error("sw.js has changed: its two lines weren't filled in.");
      writeFileSync(worker, filled);
    },
  };
}
export default defineConfig({
  base: "./",
  plugins: [react(), ...(single ? [viteSingleFile()] : [listFilesForOffline()])],
  define: { __SINGLE__: JSON.stringify(single) },
  // The normal build has two pages: Album itself and the check page anyone can use.
  build: single
    ? { outDir: "dist-single" }
    : { outDir: "dist", rollupOptions: { input: { main: "index.html", check: "check.html" } } },
});
