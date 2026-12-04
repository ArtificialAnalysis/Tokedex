import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const run = promisify(execFile);
// Match the gateway image's HEALTHCHECK start period.
const STARTUP_BUDGET_MS = 60_000;
const { positionals: [image, predecessor], values: { phase } } = parseArgs({
  allowPositionals: true,
  options: { phase: { type: 'string', default: 'all' } },
});
if (!image) throw new Error('usage: node docker/catalogue-store-smoke.mjs <local-image> [reviewed-predecessor-compiled.json] [--phase all|explicit-rebuild|unreadable-rebuild|missing-rebuild]');
assert.ok(['all', 'explicit-rebuild', 'unreadable-rebuild', 'missing-rebuild'].includes(phase), `Unknown catalogue store smoke phase: ${phase}`);
const name = `catalogue-store-${randomUUID()}`;
const volume = `${name}-state`;
const docker = async (...args) => (await run('docker', args, { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 })).stdout;
const logs = async () => {
  const result = await run('docker', ['logs', name]);
  return result.stdout + result.stderr;
};
const path = '/home/node/.tokedex/config.json';
const cataloguePath = '/home/node/.tokedex/catalogue.json';
const env = ['-e', 'TOKEDEX_MASTER_KEY=synthetic-container-master-0123456789', '-e', `TOKEDEX_VERIFIER_ROOT=${'e'.repeat(64)}`,
  '-e', `TOKEDEX_FINGERPRINT_KEY=${'f'.repeat(64)}`, '-e', 'TOKEDEX_OBSERVABILITY=off'];
const node = async (code) => docker('exec', name, 'node', '--input-type=module', '-e', code);
const writeCatalogue = async (text) => new Promise((resolve, reject) => {
  const child = spawn('docker', ['exec', '-i', name, 'node', '--input-type=module', '-e',
    `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(cataloguePath)},fs.readFileSync(0));`], { stdio: ['pipe', 'ignore', 'pipe'] });
  let error = '';
  child.stderr.on('data', (chunk) => { error += chunk; });
  child.once('error', reject);
  child.once('close', (code) => code === 0 ? resolve() : reject(new Error(error)));
  child.stdin.end(text);
});
async function waitForResponse(probe, expected, failure) {
  const deadline = Date.now() + STARTUP_BUDGET_MS;
  let state;
  let lastProbe;
  do {
    try {
      const status = (await node(probe)).trim();
      if (status === expected) return;
      lastProbe = `HTTP status: ${status || '(empty)'}`;
    } catch (error) {
      lastProbe = error.stderr?.trim() || error.message;
    }
    state = JSON.parse(await docker('inspect', '--format', '{{json .State}}', name));
    if (!state.Running) break;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  } while (Date.now() < deadline);
  const details = state.Running
    ? `readiness deadline exceeded (${STARTUP_BUDGET_MS} ms)`
    : `container ${state.Status} (exit ${state.ExitCode}, OOM killed: ${state.OOMKilled})`;
  throw new Error(`${failure}: ${details}\nLast probe: ${lastProbe}\nContainer logs:\n${await logs()}`);
}
function recoveryReady() {
  return waitForResponse(`
    const base = 'http://127.0.0.1:4000';
    const paths = ['/healthz', '/readyz', '/v1/models', '/control/catalogue/reports'];
    const statuses = await Promise.all(paths.map(async (path) =>
      (await fetch(base + path, { signal: AbortSignal.timeout(5_000) })).status));
    console.log(JSON.stringify(statuses));
  `, '[200,503,503,503]', 'container did not enter live catalogue recovery');
}
function ready() {
  // Use the control plane to read the served catalogue with the master key.
  return waitForResponse(`
    const response = await fetch('http://127.0.0.1:4000/control/v1/catalogue/groups', {
      headers: { authorization: 'Bearer synthetic-container-master-0123456789' },
      signal: AbortSignal.timeout(5_000),
    });
    console.log(response.status);
  `, '200', 'container did not serve the catalogue');
}
try {
  await docker('volume', 'create', volume);
  await docker('run', '-d', '--name', name, '--network', 'none', ...env, '-v', `${volume}:/home/node/.tokedex`, image);
  await ready();
  // Optional reviewed source-control witness: no mutable or production database capture.
  if (predecessor) {
    const file = JSON.parse(await readFile(predecessor, 'utf8'));
    const authoring = { schemaVersion: 'compiled-gateway-authoring.v1', ...file.authoring,
      adapterRegistry: file.registries.adapter, behaviorContractRegistry: file.registries.behaviorContract,
      projectionContractRegistry: file.registries.projectionContract, routingStrategyRegistry: file.registries.routingStrategy,
      modelGroupStrategyRegistry: file.registries.modelGroupStrategy, modelMetadata: file.modelMetadata };
    const { contentDigest } = await import('../typescript/packages/provider-configuration/dist/artifact-digests.js');
    const digest = contentDigest('admin-configuration.v1/authoring', authoring);
    const previous = JSON.parse(await node(`import fs from 'node:fs';console.log(fs.readFileSync(${JSON.stringify(cataloguePath)},'utf8'));`));
    const before = JSON.stringify({ ...previous, authoring, digest }, null, 2) + String.fromCharCode(10);
    await node(`import fs from 'node:fs';fs.copyFileSync(${JSON.stringify(path)},${JSON.stringify(path + '.upgrade-expected')});`);
    await writeCatalogue(before);
    await docker('restart', '-t', '10', name);
    await ready();
    const reports = JSON.parse(await node(`const r=await fetch('http://127.0.0.1:4000/control/catalogue/reports',{headers:{authorization:'Bearer synthetic-container-master-0123456789'}});if(!r.ok)throw new Error('report read failed');console.log(await r.text());`)).reports;
    assert.equal(reports.length, 1);
    assert.equal(reports[0].source, digest);
    assert.equal(reports[0].acknowledgedAt, null);
    await node(`import fs from 'node:fs';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';assert.deepEqual(fs.readFileSync(${JSON.stringify(path)}),fs.readFileSync(${JSON.stringify(path + '.upgrade-expected')}));assert.equal(createHash('sha256').update(fs.readFileSync(${JSON.stringify(reports[0].backup)})).digest('hex'),${JSON.stringify(createHash('sha256').update(before).digest('hex'))});`);
    await docker('restart', '-t', '10', name);
    await ready();
    const acknowledgment = JSON.parse(await node(`const r=await fetch('http://127.0.0.1:4000/control/catalogue/reports/${reports[0].id}/acknowledge',{method:'POST',headers:{authorization:'Bearer synthetic-container-master-0123456789'}});if(!r.ok)throw new Error('acknowledgement refused');console.log(await r.text());`));
    assert.ok(acknowledgment.reports[0].acknowledgedAt);
  }
  await node(`import fs from 'node:fs';const p=${JSON.stringify(path)};const s=JSON.parse(fs.readFileSync(p,'utf8'));s.credentialVersions={RETAINED_CREDENTIAL:11};fs.writeFileSync(p,JSON.stringify(s,null,2)+String.fromCharCode(10));fs.copyFileSync(p,p+'.expected');`);
  // `catalogue …` through the image's entrypoint; returns the envelope's data.
  const catalogue = async (...args) => JSON.parse(await docker('run', '--rm', '--network', 'none', ...env, '-v', `${volume}:/home/node/.tokedex`,
    image, 'catalogue', ...args, '--json')).data;
  if (phase === 'all' || phase === 'explicit-rebuild') {
    const obsoleteCatalogue = JSON.stringify({ schemaVersion: 'obsolete', authoring: { unknownSemanticFeature: 'retired' } });
    await writeCatalogue(obsoleteCatalogue);
    await docker('restart', '-t', '10', name);
    await recoveryReady();
    await node(`import fs from 'node:fs';import assert from 'node:assert/strict';assert.equal(fs.readFileSync(${JSON.stringify(cataloguePath)},'utf8'),${JSON.stringify(obsoleteCatalogue)});assert.deepEqual(fs.readFileSync(${JSON.stringify(path)}),fs.readFileSync(${JSON.stringify(path + '.expected')}));`);
    await docker('stop', '-t', '10', name);
    // Apply always takes a review digest; a well-formed one reaches the stored catalogue, which this build cannot read.
    const anyReviewDigest = `sha256:${'0'.repeat(64)}`;
    for (const argv of [['preview'], ['apply', '--acknowledge', anyReviewDigest]]) await assert.rejects(catalogue(...argv), /catalogue rebuild --acknowledge/);
    const digest = createHash('sha256').update(obsoleteCatalogue).digest('hex');
    const rebuilt = (await catalogue('rebuild', '--acknowledge', digest)).outcome;
    assert.equal(rebuilt.recovery.hash, digest);
    await docker('start', name);
    await ready();
    await node(`import fs from 'node:fs';import assert from 'node:assert/strict';assert.equal(fs.readFileSync(${JSON.stringify(rebuilt.recovery.backup)},'utf8'),${JSON.stringify(obsoleteCatalogue)});assert.deepEqual(fs.readFileSync(${JSON.stringify(path)}),fs.readFileSync(${JSON.stringify(path + '.expected')}));`);
    console.log('Obsolete catalogue: live refusal and explicit rebuild retained the operator state.');
  }
  if (phase === 'all' || phase === 'unreadable-rebuild') {
    const priorWarningCount = (await logs()).split('catalogue_rebuilt').length - 1;
    const invalidCatalogue = '{synthetic-invalid-catalogue';
    await writeCatalogue(invalidCatalogue);
    await docker('restart', '-t', '10', name);
    await ready();
    const recoveryStatus = (await catalogue('status')).status;
    assert.equal(recoveryStatus.recovery.reason, 'unparseable');
    await node(`import fs from 'node:fs';import assert from 'node:assert/strict';const p=${JSON.stringify(path)};assert.deepEqual(fs.readFileSync(p),fs.readFileSync(p+'.expected'));const backup=${JSON.stringify(recoveryStatus.recovery.backup)};assert.equal(fs.readFileSync(backup,'utf8'),${JSON.stringify(invalidCatalogue)});assert.equal(fs.statSync(backup).mode & 0o777,0o600);`);
    const warningCount = (await logs()).split('catalogue_rebuilt').length - 1;
    assert.equal(warningCount, priorWarningCount + 1);
    await docker('restart', '-t', '10', name);
    await ready();
    assert.equal((await logs()).split('catalogue_rebuilt').length - 1, warningCount);
    await node(`import fs from 'node:fs';import assert from 'node:assert/strict';const p=${JSON.stringify(path)};assert.deepEqual(fs.readFileSync(p),fs.readFileSync(p+'.expected'));assert.equal(JSON.parse(fs.readFileSync(p,'utf8')).credentialVersions.RETAINED_CREDENTIAL,11);`);
    console.log('Unreadable catalogue: automatic rebuild backed up the original, warned once, and retained the operator state and credential floors.');
  }
  if (phase === 'all' || phase === 'missing-rebuild') {
    await node(`import fs from 'node:fs';fs.unlinkSync(${JSON.stringify(cataloguePath)});`);
    await docker('restart', '-t', '10', name);
    await ready();
    await node(`import fs from 'node:fs';import assert from 'node:assert/strict';const p=${JSON.stringify(path)};assert.deepEqual(fs.readFileSync(p),fs.readFileSync(p+'.expected'));assert.ok(JSON.parse(fs.readFileSync(${JSON.stringify(cataloguePath)},'utf8')).authoring.modelGroupStrategyRegistry);`);
    console.log('Missing catalogue: automatic rebuild restored the catalogue and retained the operator state.');
  }
} finally {
  await docker('rm', '-f', name).catch(() => undefined);
  await docker('volume', 'rm', volume).catch(() => undefined);
}
