import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, it } from "vitest";

import { DASHBOARD_BUILD_COMMAND } from "./fallback.js";
import type { DashboardAssets } from "./serve.js";

const fixtures: string[] = [];

afterEach(() => {
  for (const fixture of fixtures.splice(0))
    rmSync(fixture, { recursive: true, force: true });
});

describe("loadDashboardAssets", () => {

  it("uses the root-only fallback for missing or incomplete exports", async () => {
    const cases: Array<[string, Record<string, Uint8Array>, unknown]> = [
      ["missing manifest", { "index.html": Buffer.from("ignored") }, undefined],
      [
        "manifest without index",
        { "chunk.js": Buffer.from("ignored") },
        ["chunk.js"],
      ],
      [
        "missing declared file",
        { "index.html": Buffer.from("ignored") },
        ["index.html", "missing.js"],
      ],
      [
        "invalid traversal path",
        { "index.html": Buffer.from("ignored") },
        ["index.html", "../secret"],
      ],
      [
        "traversal beside a bracket asset",
        { "index.html": Buffer.from("ignored") },
        ["index.html", "_next/[slug]/../secret.js"],
      ],
      [
        "encoded traversal path",
        { "index.html": Buffer.from("ignored") },
        ["index.html", "_next/%2e%2e/secret.js"],
      ],
      [
        "encoded brackets in a filesystem path",
        { "index.html": Buffer.from("ignored") },
        ["index.html", "_next/%5Bslug%5D.js"],
      ],
    ];

    for (const [name, tree, manifest] of cases) {
      const load = await isolatedLoader(tree, manifest);
      assert.throws(() => load({ required: true }), /missing or unreadable/, name);
      const assets = load();
      assert.match(assets.html, /dashboard assets have not been built/i, name);
      assert.match(assets.html, /<title>Tokedex dashboard assets missing<\/title>/, name);
      assert.ok(assets.html.includes(DASHBOARD_BUILD_COMMAND), name);
      assert.equal(assets.files, undefined, name);
    }
  });

  it("names only workspace scripts that exist in its recovery command", () => {
    const { scripts } = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    const named = [...DASHBOARD_BUILD_COMMAND.matchAll(/pnpm (?!install\b)([\w:-]+)/g)].map(([, script]) => script);
    assert.ok(named.length > 0, DASHBOARD_BUILD_COMMAND);
    for (const script of named) assert.ok(Object.hasOwn(scripts, script!), script);
  });

  it("refuses symlinks even when their asset names contain literal brackets", async () => {
    const file = "_next/static/chunks/pages/docs/[slug]-a1b2.js";
    const load = await isolatedLoader({
      "index.html": Buffer.from("<p>dashboard</p>"),
      [file]: Buffer.from("original asset"),
    }, ["index.html", file]);
    assert.equal(load({ required: true }).html, "<p>dashboard</p>");
    const root = fixtures.at(-1)!;
    const target = join(root, "private.js");
    writeFileSync(target, "private asset");
    rmSync(join(root, "dist", "assets", file));
    symlinkSync(target, join(root, "dist", "assets", file));
    assert.equal(load().files, undefined);
    assert.match(load().html, /dashboard assets have not been built/i);
  });
});

async function isolatedLoader(
  tree: Record<string, Uint8Array>,
  manifest: unknown,
): Promise<(options?: { required?: boolean }) => DashboardAssets> {
  const root = mkdtempSync(join(tmpdir(), "tokedex-dashboard-runtime-"));
  fixtures.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "dist", "assets"), { recursive: true });
  cpSync(
    new URL("./runtime.ts", import.meta.url),
    join(root, "src", "runtime.ts"),
  );
  cpSync(
    new URL("./fallback.ts", import.meta.url),
    join(root, "src", "fallback.ts"),
  );
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
  for (const [file, bytes] of Object.entries(tree)) {
    const destination = join(root, "dist", "assets", file);
    mkdirSync(join(destination, ".."), { recursive: true });
    writeFileSync(destination, bytes);
  }
  if (manifest !== undefined) {
    writeFileSync(
      join(root, "dist", "assets", "manifest.json"),
      JSON.stringify(manifest),
    );
  }
  // Each fixture is a directory of its own, so its module is loaded afresh;
  // a query string would hide the `.ts` extension from Vitest's transform.
  const module = (await import(
    pathToFileURL(join(root, "src", "runtime.ts")).href
  )) as {
    loadDashboardAssets: (options?: { required?: boolean }) => DashboardAssets;
  };
  return module.loadDashboardAssets;
}
