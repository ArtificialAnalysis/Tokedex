// Runtime loader for the generated dashboard assets. Generated files live under
// `dist/assets/` and are produced by this package's build script. When missing,
// return a committed fallback page (root-only) instead of making gateway roots
// 404.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { FALLBACK_DASHBOARD_HTML } from "./fallback.js";
import type { DashboardAssets } from "./serve.js";

export function loadDashboardAssets(options: { required?: boolean } = {}): DashboardAssets {
  const dir = join(packageRoot(), "dist", "assets");
  try {
    const manifest: unknown = JSON.parse(
      readFileSync(join(dir, "manifest.json"), "utf8"),
    );
    if (!Array.isArray(manifest) || !manifest.includes("index.html"))
      throw new Error("Incomplete export");
    const files: Record<string, Uint8Array> = {};
    for (const file of manifest) {
      if (
        typeof file !== "string" ||
        !/^[a-zA-Z0-9_./\[\]-]+$/.test(file) ||
        file.split("/").some((part) => !part || part === "." || part === "..")
      )
        throw new Error("Invalid export path");
      let path = dir;
      for (const part of file.split("/")) {
        path = join(path, part);
        if (lstatSync(path).isSymbolicLink()) throw new Error("Export symlink");
      }
      files[file] = readFileSync(path);
    }
    return { html: new TextDecoder().decode(files["index.html"]), files };
  } catch {
    if (options.required) throw new Error("The gateway dashboard is missing or unreadable. Reinstall the matching gateway release.");
    return { html: FALLBACK_DASHBOARD_HTML };
  }
}

function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return dirname(dirname(fileURLToPath(import.meta.url)));
    dir = parent;
  }
}
