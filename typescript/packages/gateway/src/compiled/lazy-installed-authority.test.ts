import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'vitest';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

test('fixture gateways admit their own complete authority without validating an unused production catalogue', async () => {
  const runtimeUrl = new URL('../../../provider-runtime-assets/generated/runtime.v1.json', import.meta.url).href;
  const fixtureUrl = new URL('./installed-authority.fixtures.ts', import.meta.url).href;
  const installedUrl = new URL('./installed-authority.ts', import.meta.url).href;
  const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== ${JSON.stringify(runtimeUrl)}) return loaded;
      const runtime = JSON.parse(readFileSync(new URL(url), 'utf8'));
      runtime.compiled.contentDigest = 'sha256:' + '0'.repeat(64);
      const source = JSON.stringify(runtime);
      return { ...loaded, source: loaded.format === 'json' ? source : 'export default JSON.parse(' + JSON.stringify(source) + ');' };
    } });
    const { defaultTestAuthority } = await import(${JSON.stringify(fixtureUrl)});
    const fixture = defaultTestAuthority();
    fixture.validate();
    assert.ok(fixture.authority.input.deploymentGroups.length > 0);
    const { createInstalledCompiledGatewayAuthority } = await import(${JSON.stringify(installedUrl)});
    assert.throws(() => createInstalledCompiledGatewayAuthority(), /content digest does not match/);
    console.log('fixture admitted; unused invalid production refused');
  `], { timeout: 30_000 });
  assert.equal(stdout, 'fixture admitted; unused invalid production refused\n');
});
