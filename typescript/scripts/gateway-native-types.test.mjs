import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

const LOADER = fileURLToPath(new URL("./gateway-native-types.mjs", import.meta.url));
const supported = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types");

function fixture(files, body) {
  const root = mkdtempSync(join(tmpdir(), "gateway-native-types-"));
  try {
    for (const [name, source] of Object.entries({ "package.json": '{"type":"module"}', ...files })) {
      const path = join(root, name);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, source);
    }
    body(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

function run(root, source) {
  const result = spawnSync(process.execPath, ["--experimental-transform-types", "--import", LOADER, "--input-type=module", "-e", source], {
    cwd: root, encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
}

test.skipIf(!supported)("relative NodeNext imports preserve initialization and singleton identity with native TypeScript transforms", () => {
  fixture({
    "value.ts": `globalThis.nativeInitializationCount = (globalThis.nativeInitializationCount ?? 0) + 1;
export enum Kind { First = 7 }
export namespace Values { export const offset = 2; }
export class Item { constructor(readonly kind: Kind) {} }
export const singleton = {};`,
    "nested/consumer.ts": "import { singleton } from '../value.js'; export { singleton };",
  }, (root) => run(root, `import assert from 'node:assert/strict';
import { Kind, Item, Values, singleton } from './value.js';
import { singleton as direct } from './value.ts';
import { singleton as indirect } from './nested/consumer.js';
assert.equal(new Item(Kind.First).kind + Values.offset, 9);
assert.equal(singleton, direct);
assert.equal(singleton, indirect);
assert.equal(globalThis.nativeInitializationCount, 1);`));
});

test.skipIf(!supported)("existing JavaScript and its dependency errors take precedence over neighbouring TypeScript", () => {
  fixture({
    "existing.js": "export const selected = 'javascript';",
    "existing.ts": "throw new Error('incorrect TypeScript precedence');",
    "broken.js": "import 'missing-private-test-dependency';",
    "broken.ts": "throw new Error('incorrect dependency-error fallback');",
  }, (root) => run(root, `import assert from 'node:assert/strict';
import { selected } from './existing.js';
assert.equal(selected, 'javascript');
await assert.rejects(import('./broken.js'), error => error.code === 'ERR_MODULE_NOT_FOUND' && error.message.includes('missing-private-test-dependency'));`));
});

test.skipIf(!supported)("package exports and genuinely missing imports retain Node's rejection boundary", () => {
  fixture({
    "node_modules/private-test-module/package.json": '{"type":"module","exports":{".":"./index.js"}}',
    "node_modules/private-test-module/index.js": "export const published = true;",
    "node_modules/private-test-module/internal.ts": "throw new Error('package export boundary was bypassed');",
    "directory.ts/entry.js": "throw new Error('a directory is not TypeScript source');",
  }, (root) => run(root, `import assert from 'node:assert/strict';
import { published } from 'private-test-module';
assert.equal(published, true);
await assert.rejects(import('private-test-module/internal.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
await assert.rejects(import('./missing.js'), { code: 'ERR_MODULE_NOT_FOUND' });
await assert.rejects(import('./directory.js'), { code: 'ERR_MODULE_NOT_FOUND' });`));
});
