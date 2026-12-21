import { singleWireOperation } from '../../../packages/provider-configuration/src/group-operations.js';
import assert from 'node:assert/strict';
import { bundleInContainerModuleV2 } from '../../../packages/_live-conformance/src/post-sdk/in-container-module-v2.js';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'vitest';
import { testArtifact } from '../../../packages/provider-configuration/src/catalogue-file.fixtures.js';
import type { CompiledProviderConfiguration } from '../../../packages/provider-configuration/src/schemas.js';
import { assertHealthy, selectSmokeCases, waitForHealthyContainer } from '../../../../docker/verify-compiled-gateway-image.js';

for (const existingImage of [false, true]) {
  test(`image smoke ${existingImage ? 'uses and preserves a supplied image' : 'builds and removes its own image'}`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'image-smoke-command-'));
    try {
      const log = join(directory, 'commands.jsonl');
      writeFileSync(join(directory, 'docker'), `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.DOCKER_COMMAND_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(process.argv[2] === 'buildx' ? 0 : 1);
`, { mode: 0o755 });
      assert.throws(() => execFileSync(process.execPath, [
        '--import', 'tsx', new URL('../../../../docker/verify-compiled-gateway-image.ts', import.meta.url).pathname,
        '--phase', 'entrypoint',
        ...(existingImage ? ['--image', 'gateway-release:test'] : []),
      ], {
        env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH}`, DOCKER_COMMAND_LOG: log },
        stdio: 'pipe',
      }));
      const commands = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]);
      const cleanup = commands.find((args) => args.includes('/qa/state'));
      assert.ok(cleanup, 'private test state is removed through the root helper');
      assert.deepEqual(cleanup.slice(0, 7), ['run', '--rm', '--network', 'none', '--user', '0:0', '--mount']);
      assert.match(cleanup[7]!, /^type=bind,src=.+,dst=\/qa$/);
      assert.deepEqual(cleanup.slice(-5), ['--entrypoint', 'rm', existingImage ? 'gateway-release:test' : commands[0]![commands[0]!.indexOf('-t') + 1], '-rf', '/qa/state']);
      if (existingImage) {
        assert.equal(commands.length, 2);
        assert.equal(commands[0]?.[0], 'run');
        assert.ok(commands[0]?.includes('gateway-release:test'));
      } else {
        assert.deepEqual(commands[0]?.slice(0, 3), ['buildx', 'build', '--load']);
        assert.deepEqual(commands.at(-1)?.slice(0, 3), ['image', 'rm', '--force']);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

function configuration(): CompiledProviderConfiguration {
  return testArtifact('compiled.v1.json') as CompiledProviderConfiguration;
}

test('smoke selection follows replaced public/native IDs and origins, not model names or cross-dialect Groups', () => {
  const input = configuration();
  for (const group of input.deploymentGroups) group.publicModelId = `public-${group.clientDialectId}`;
  for (const deployment of input.deployments) {
    deployment.upstreamModelId = `native-${deployment.providerApiId}`;
    deployment.providerApiOrigin = 'https://replacement.invalid';
  }
  const cases = selectSmokeCases(input);
  assert.deepEqual(cases['openai.chat-completions'], {
    publicModelId: 'public-openai.chat-completions',
    upstreamModelId: 'native-openai-chat-completions',
    url: 'https://replacement.invalid/v1/chat/completions',
    providerDialectId: 'openai.chat-completions',
  });
  assert.deepEqual(cases['google.generate-content'], {
    publicModelId: 'public-google.generate-content',
    upstreamModelId: 'native-google-generate-content',
    url: 'https://replacement.invalid/v1beta/models/native-google-generate-content:generateContent',
    providerDialectId: 'google.generate-content',
  });
});

test('the Chat smoke reaches OpenAI through Responses when no OpenAI Chat Completions route is served', () => {
  const input = configuration();
  const native = new Set(input.deployments.filter((deployment) => deployment.providerApiId === 'openai-chat-completions').map((deployment) => deployment.deploymentId));
  input.deploymentGroups = input.deploymentGroups.filter((group) => !group.deploymentIds.some((id) => native.has(id)));
  const selected = selectSmokeCases(input)['openai.chat-completions']!;
  const group = input.deploymentGroups.find((entry) => entry.clientDialectId === 'openai.chat-completions' && entry.publicModelId === selected.publicModelId)!;
  const deployment = input.deployments.find((entry) => entry.deploymentId === group.deploymentIds[0])!;
  assert.equal(singleWireOperation(group).providerDialectId, 'openai.responses');
  assert.equal(deployment.providerApiId, 'openai-responses');
  assert.equal(selected.providerDialectId, 'openai.responses');
  assert.equal(selected.url, `${deployment.providerApiOrigin}/v1/responses`);
});

test('the Chat smoke picks a Group the offline preload answers even when other hosts sort first', () => {
  const input = configuration();
  const deploymentOf = (group: CompiledProviderConfiguration['deploymentGroups'][number]) =>
    input.deployments.find((deployment) => deployment.deploymentId === group.deploymentIds[0])!;
  const chat = (group: CompiledProviderConfiguration['deploymentGroups'][number]) =>
    group.clientDialectId === 'openai.chat-completions' && singleWireOperation(group).providerDialectId === 'openai.chat-completions';
  const hosted = input.deploymentGroups.filter((group) => chat(group) && deploymentOf(group).providerApiId !== 'openai-chat-completions');
  assert.ok(hosted.some((group) => group.enabled && group.discovery.listed && group.capabilities.includes('streaming.lifecycle')));
  input.deploymentGroups = [...hosted, ...input.deploymentGroups.filter((group) => !hosted.includes(group))];
  const selected = selectSmokeCases(input)['openai.chat-completions']!;
  const deployment = input.deployments.find((entry) => entry.upstreamModelId === selected.upstreamModelId
    && `${entry.providerApiOrigin}/v1/chat/completions` === selected.url)!;
  assert.equal(deployment.providerApiId, 'openai-chat-completions');
  assert.equal(selected.url, 'https://api.openai.com/v1/chat/completions');
});

for (const reason of ['disabled-group', 'unlisted', 'disabled-deployment', 'missing-capability', 'cross-dialect', 'ambiguous-target', 'unanswered-provider-api', 'unsupplied-credential'] as const) {
  test(`smoke selection fails closed for ${reason} instead of silently losing streaming coverage`, () => {
    const input = configuration();
    for (const group of input.deploymentGroups.filter((entry) => entry.clientDialectId === 'openai.chat-completions')) {
      if (reason === 'disabled-group') group.enabled = false;
      if (reason === 'unlisted') group.discovery.listed = false;
      if (reason === 'disabled-deployment') {
        for (const deployment of input.deployments.filter((entry) => group.deploymentIds.includes(entry.deploymentId))) deployment.enabled = false;
      }
      if (reason === 'missing-capability') group.capabilities = [];
      if (reason === 'cross-dialect') singleWireOperation(group).providerDialectId = 'anthropic.messages';
      if (reason === 'ambiguous-target') group.deploymentIds.push('another-deployment');
      for (const deployment of input.deployments.filter((entry) => group.deploymentIds.includes(entry.deploymentId))) {
        if (reason === 'unanswered-provider-api') deployment.providerApiId = 'deepinfra-chat-completions';
        if (reason === 'unsupplied-credential') deployment.credentialResolverRef = { kind: 'environment', reference: 'DEEPINFRA_API_KEY' };
      }
    }
    // Disabling a shared deployment can also remove another required dialect.
    assert.throws(() => selectSmokeCases(input), /lacks eligible .* smoke coverage/);
  });
}

test('Responses smoke requires provider continuation, not just ordinary history', () => {
  const input = configuration();
  for (const group of input.deploymentGroups.filter((entry) => entry.clientDialectId === 'openai.responses')) {
    group.capabilities = ['conversation.history'];
  }
  assert.throws(() => selectSmokeCases(input), /openai.responses smoke coverage \(continuation.provider-state\)/);
});

test('preload accepts only the selected native target and preserves duplicate rejection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalogue-smoke-test-'));
  try {
    const cases = selectSmokeCases(configuration());
    cases['openai.chat-completions'] = {
      publicModelId: 'public-alias', upstreamModelId: 'replacement-native', url: 'https://replacement.invalid/v1/chat/completions', providerDialectId: 'openai.chat-completions',
    };
    cases['google.generate-content'] = {
      publicModelId: 'google-alias', upstreamModelId: 'google-native', url: 'https://replacement.invalid/v1beta/models/google-native:generateContent', providerDialectId: 'google.generate-content',
    };
    writeFileSync(join(dir, 'smoke-cases.json'), JSON.stringify(cases));
    copyFileSync(new URL('../../../../docker/compiled-gateway-entrypoint-preload.mjs', import.meta.url), join(dir, 'preload.mjs'));
    execFileSync(process.execPath, ['--import', join(dir, 'preload.mjs'), '--input-type=module', '-'], {
      input: await bundleInContainerModuleV2(new URL('../../../../docker/in-container/preload-proof.ts', import.meta.url), {}),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preload answers a Chat smoke routed through Responses, buffered and streamed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalogue-smoke-test-'));
  try {
    const cases = selectSmokeCases(configuration());
    cases['openai.chat-completions'] = {
      publicModelId: 'public-alias', upstreamModelId: 'chat-through-responses', url: 'https://replacement.invalid/v1/responses', providerDialectId: 'openai.responses',
    };
    writeFileSync(join(dir, 'smoke-cases.json'), JSON.stringify(cases));
    copyFileSync(new URL('../../../../docker/compiled-gateway-entrypoint-preload.mjs', import.meta.url), join(dir, 'preload.mjs'));
    execFileSync(process.execPath, ['--import', join(dir, 'preload.mjs'), '--input-type=module', '-'], {
      input: await bundleInContainerModuleV2(new URL('../../../../docker/in-container/preload-responses-proof.ts', import.meta.url), {}),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeContainer(states: (atMs: number) => object) {
  let clock = 0;
  return {
    inspect: async () => JSON.stringify(states(clock)),
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
  };
}

const starting = { Running: true, Status: 'running', Health: { Status: 'starting', Log: [{ ExitCode: 1, Output: 'unhealthy: unreachable: ECONNREFUSED' }] } };
const healthy = { Running: true, Status: 'running', Health: { Status: 'healthy', Log: [{ ExitCode: 0, Output: 'healthy\n' }] } };

test('the image check waits through a first start slower than the old 10 s wait', async () => {
  const fake = fakeContainer((atMs) => (atMs < 22_000 ? starting : healthy));
  assert.equal(await waitForHealthyContainer(fake), undefined);
});

test('a container that stops while starting fails the image check at once', async () => {
  const fake = fakeContainer(() => ({ Running: false, Status: 'exited' }));
  await assert.rejects(waitForHealthyContainer(fake), /gateway container exited before its healthcheck passed/u);
  assert.equal(fake.now(), 0);
});

test('a gateway that stays unready fails the image check after its budget with the last check', async () => {
  const fake = fakeContainer(() => starting);
  await assert.rejects(waitForHealthyContainer({ ...fake, budgetMs: 1_000 }), /did not pass within 1000 ms; last check: unhealthy: unreachable: ECONNREFUSED/u);
  assert.equal(fake.now(), 1_000);
});

for (const failure of ['none', 'release', 'status'] as const) {
  test(`the image verifier ${failure === 'none' ? 'checks' : 'rejects'} readiness identity after a healthy signal: ${failure}`, async () => {
    const captured: string[][] = [];
    const dockerCommand = async (args: readonly string[], source?: string) => {
      captured.push([...args]);
      if (args[0] === 'inspect') return JSON.stringify(healthy);
      assert.deepEqual(args, ['exec', '-i', '--env', 'NODE_OPTIONS=', 'gateway', 'node', '--input-type=module', '-']);
      assert.ok(source);
      return execFileSync(process.execPath, ['--input-type=module', '-'], {
        input: `import fixtureAssert from 'node:assert/strict';
globalThis.fetch = async (url, options) => {
  fixtureAssert.equal(url, 'http://127.0.0.1:4000/readyz');
  fixtureAssert.equal(options.headers, undefined);
  return Response.json({ ok: true, release: { environment: 'image-qa', commit_sha: '${failure === 'release' ? 'd' : 'c'}'.repeat(40) }, service: 'tokedex' }, { status: ${failure === 'status' ? 503 : 200} });
};
${source}`,
        encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
      });
    };
    if (failure === 'none') await assertHealthy('gateway', dockerCommand);
    else await assert.rejects(assertHealthy('gateway', dockerCommand), failure === 'status'
      ? /readiness endpoint did not answer 200/u : /Expected values to be strictly deep-equal/u);
    assert.equal(captured.length, 2);
  });
}
