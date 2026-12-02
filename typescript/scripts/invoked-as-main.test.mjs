import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "vitest";
import { pathToFileURL } from "node:url";

import { isInvokedAsMain } from "./invoked-as-main.mjs";

const scratch = mkdtempSync(join(tmpdir(), "invoked-as-main-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const real = join(scratch, "real");
const other = join(scratch, "other.mjs");
const script = join(real, "script.mjs");
const linked = join(scratch, "linked");
const loop = join(scratch, "loop");
mkdirSync(real);
writeFileSync(script, "");
writeFileSync(other, "");
symlinkSync(real, linked, "dir");
symlinkSync(loop, loop);
const moduleUrl = pathToFileURL(script).href;

test("a script run through a symlinked directory is main, as Node treats it", () => {
  assert.equal(isInvokedAsMain(moduleUrl, join(linked, "script.mjs")), true);
  assert.equal(isInvokedAsMain(moduleUrl, script), true);
});

test("a missing argv[1] is not main", () => {
  assert.equal(isInvokedAsMain(moduleUrl, undefined), false);
  assert.equal(isInvokedAsMain(moduleUrl, ""), false);
});

test("a different file is not main", () => {
  assert.equal(isInvokedAsMain(moduleUrl, other), false);
});

test("an argv[1] that does not exist at another path is not main", () => {
  assert.equal(isInvokedAsMain(moduleUrl, join(real, "absent.mjs")), false);
  // What Node puts in argv[1] for an eval'd worker.
  assert.equal(isInvokedAsMain(moduleUrl, "[worker eval]"), false);
});

test("a module path that does not resolve throws, rather than skipping main", () => {
  const absent = join(real, "absent.mjs");
  assert.throws(() => isInvokedAsMain(pathToFileURL(absent).href, absent), { code: "ENOENT" });
  assert.throws(() => isInvokedAsMain(pathToFileURL(absent).href, other), { code: "ENOENT" });
  assert.throws(() => isInvokedAsMain(pathToFileURL(absent).href, "[worker eval]"), { code: "ENOENT" });
  assert.throws(() => isInvokedAsMain("data:text/javascript,", script), { code: "ERR_INVALID_URL_SCHEME" });
});

test("an argv[1] error other than ENOENT throws", () => {
  assert.throws(() => isInvokedAsMain(moduleUrl, join(other, "x")), { code: "ENOTDIR" });
  assert.throws(() => isInvokedAsMain(moduleUrl, loop), { code: "ELOOP" });
});

test("an entrypoint whose file is gone once loaded fails visibly, not as a silent success", () => {
  const entry = join(scratch, "vanishing.mjs");
  const marker = join(scratch, "vanishing.ran");
  writeFileSync(entry, [
    'import { unlinkSync, writeFileSync } from "node:fs";',
    'import { fileURLToPath } from "node:url";',
    `import { isInvokedAsMain } from ${JSON.stringify(new URL("./invoked-as-main.mjs", import.meta.url).href)};`,
    "unlinkSync(fileURLToPath(import.meta.url));",
    `if (isInvokedAsMain(import.meta.url)) { writeFileSync(${JSON.stringify(marker)}, "ran"); process.exit(7); }`,
    "",
  ].join("\n"));
  const child = spawnSync(process.execPath, [entry], { encoding: "utf8" });
  assert.notEqual(child.status, 0, child.stderr);
  assert.notEqual(child.status, 7, "the main block ran");
  assert.match(child.stderr, /ENOENT/u);
  assert.match(child.stderr, /vanishing\.mjs/u);
  assert.equal(existsSync(marker), false);
});

test("an entrypoint whose file is gone after its own lookup, before argv[1]'s, fails visibly", () => {
  // Real-pathed, so argv[1] is lexically the module's own path.
  const entry = join(realpathSync(scratch), "vanishing-between.mjs");
  const marker = join(scratch, "vanishing-between.ran");
  // The child patches fs.realpathSync, and syncBuiltinESMExports makes the
  // helper's named import see it: the first lookup succeeds, then removes the file.
  writeFileSync(entry, [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'import { fileURLToPath } from "node:url";',
    `import { isInvokedAsMain } from ${JSON.stringify(new URL("./invoked-as-main.mjs", import.meta.url).href)};`,
    "const original = fs.realpathSync;",
    "let calls = 0;",
    "fs.realpathSync = (...args) => { calls += 1; const found = original(...args); if (calls === 1) fs.unlinkSync(fileURLToPath(import.meta.url)); return found; };",
    "syncBuiltinESMExports();",
    "try {",
    `  if (isInvokedAsMain(import.meta.url)) { fs.writeFileSync(${JSON.stringify(marker)}, "ran"); process.exit(7); }`,
    "} finally {",
    "  fs.realpathSync = original;",
    "  syncBuiltinESMExports();",
    "  process.stderr.write(`realpath calls: ${calls}\\n`);",
    "}",
    "",
  ].join("\n"));
  const child = spawnSync(process.execPath, [entry], { encoding: "utf8" });
  assert.notEqual(child.status, 0, child.stderr);
  assert.notEqual(child.status, 7, "the main block ran");
  assert.match(child.stderr, /realpath calls: 2\n/u);
  assert.match(child.stderr, /ENOENT/u);
  assert.match(child.stderr, /vanishing-between\.mjs/u);
  assert.equal(existsSync(entry), false);
  assert.equal(existsSync(marker), false);
});
