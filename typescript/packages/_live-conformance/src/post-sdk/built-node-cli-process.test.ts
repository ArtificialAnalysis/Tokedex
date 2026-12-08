import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'vitest';
import { exclusiveRelayCalls, observeBuiltCli } from './built-node-cli-process.js';

test.each(['', ' (reviewed catalogue, declarative config, read-only)'])('reads the bound port from the CLI readiness line with suffix %j', async (suffix) => {
  const child = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    console.error('tokedex-gateway listening on http://127.0.0.1:4444 (misleading stderr)');
    const server = http.createServer((_, response) => response.end('ready'));
    server.listen(0, '127.0.0.1', () => {
      console.log('tokedex-gateway listening on http://127.0.0.1:' + server.address().port + ${JSON.stringify(suffix)});
    });
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  const cli = observeBuiltCli(child);
  try {
    const port = await cli.waitForListening();
    assert.notEqual(port, 4444);
    const response = await fetch(`http://127.0.0.1:${port}`, { signal: AbortSignal.timeout(1_000) });
    assert.equal(await response.text(), 'ready');
  } finally {
    const closed = once(child, 'close');
    child.kill();
    await closed;
  }
});

test('reports built CLI stderr from a process that exits before listening', async () => {
  const cli = observeBuiltCli(spawn(process.execPath, ['-e', "console.error('fixture startup error'); process.exitCode = 7;"]));
  await assert.rejects(cli.waitForListening(), /exited before listening \(7\)\nstdout:\n\nstderr:\nfixture startup error/u);
});

test('reports built CLI stderr when startup never announces readiness', async () => {
  const child = spawn(process.execPath, ['-e', "console.error('still starting'); setInterval(() => {}, 1000);"]);
  const cli = observeBuiltCli(child);
  try {
    await once(child.stderr!, 'data');
    await assert.rejects(cli.waitForListening({ timeoutMs: 10 }), /did not listen within 10ms[\s\S]*stderr:\nstill starting/u);
  } finally {
    const closed = once(child, 'close');
    child.kill();
    await closed;
  }
});

test('a shared built CLI refuses a relay call that overlaps another and names the case still running', async () => {
  const relayCall = exclusiveRelayCalls();
  let finishFirst: (reply: string) => void = () => undefined;
  const running = relayCall('first-case', () => new Promise<string>((resolve) => { finishFirst = resolve; }));
  let overlappingStarted = false;
  await assert.rejects(
    relayCall('second-case', async () => { overlappingStarted = true; }),
    /still running the relay call of first-case, whose case has not finished its cleanup; second-case cannot start/u,
  );
  assert.equal(overlappingStarted, false);
  finishFirst('first reply');
  assert.equal(await running, 'first reply');
  // A call that failed has finished too: the next one runs.
  await assert.rejects(relayCall('second-case', async () => { throw new Error('synthetic call failure'); }), /synthetic call failure/u);
  assert.equal(await relayCall('third-case', async () => 'third reply'), 'third reply');
});
