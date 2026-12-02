// The built Docker image's observability store migration: a v6 store keeps
// its rows and compatible stores boot, with no network. The other built Docker
// image cases are in the sibling built-docker-image.*.gateway-artifact.ts files.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, test } from "vitest";
import {
  MASTER_KEY,
  buildDockerSuiteImageV2,
  dockerCellFailureV2,
  removeDockerSuiteImageV2,
  tagDockerSuiteImageV2,
} from "./built-docker-image-artifact.js";
import { postSdkResourceIdV2, runDockerCellWithDiagnosticsV2, runDockerCommandV2 } from "./built-docker-gateway-v2.js";

beforeAll(buildDockerSuiteImageV2);
afterAll(removeDockerSuiteImageV2);

test('built Docker gateway migrates v6 observability stores without losing rows and boots compatible stores', async (t) => {
  const tag = `tokedex-stale-store:${process.pid}-${Date.now()}`;
  const container = `tokedex-stale-store-${postSdkResourceIdV2()}`;
  const qa = await mkdtemp(join(tmpdir(), 'tokedex-stale-store-docker-'));
  return await runDockerCellWithDiagnosticsV2({
    failure: error => dockerCellFailureV2(error, undefined, { gateway: container }),
    run: async () => {
      await chmod(qa, 0o755);
      const { openObservabilityStore } = await import(new URL('../../../gateway/dist/observability/store/sqlite-store.js', import.meta.url).href);
      const store = await openObservabilityStore({ path: ':memory:' });
      const schema = store.db.prepare("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name").all();
      store.close();
      await writeFile(join(qa, 'fixture.mjs'), await readFile(new URL('../../dist/post-sdk/stale-store-gateway-fixture.js', import.meta.url)));
      await writeFile(join(qa, 'exercise.mjs'), `import { exerciseSqliteStartup } from './fixture.mjs'; await exerciseSqliteStartup({ entry: '/app/dist/container-entrypoint.js', port: 4000, masterKey: ${JSON.stringify(MASTER_KEY)}, schema: ${JSON.stringify(schema)}, configEnablesObservability: true }); console.log('Stale store startup matrix passed');`);
      await tagDockerSuiteImageV2(tag);
      await t.annotate(`Docker image: ${(await runDockerCommandV2(['image', 'inspect', '--format', '{{.Id}}', tag])).trim()}`);
      const output = await runDockerCommandV2(['run', '--name', container, '--network', 'none', '--mount', `type=bind,src=${qa},dst=/qa,readonly`, '--entrypoint', 'node', tag, '/qa/exercise.mjs']);
      assert.match(output, /Stale store startup matrix passed/u);
    },
    cleanup: async () => {
      await runDockerCommandV2(['rm', '--force', container]).catch(() => undefined);
      await runDockerCommandV2(['image', 'rm', '--force', tag]).catch(() => undefined);
      await rm(qa, { recursive: true, force: true });
    },
  });
});
