import assert from 'node:assert/strict';
import { afterAll, test } from 'vitest';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { fixtureCredentials, retainAuthorityClosure } from './authority.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway, startNativeGateway } from './gateway-consumer.mjs';
import { closeConsumers, consume } from './parity.mjs';

afterAll(() => closeConsumers());

const { compiled } = getInstalledRuntime();
const messages = [{ role: 'user', content: 'Read the project name.' }];
const controls = {
  messages: { messages, max_tokens: 2048, thinking: { type: 'disabled' } },
  'chat.completions': { messages, reasoning_effort: 'none' },
  responses: { input: messages[0].content, reasoning: { effort: 'none' } },
};

function route(deployment) {
  const { providerId, upstreamModelId, deploymentId, operations } = deployment;
  const groups = compiled.deploymentGroups.filter((group) => group.deploymentIds.includes(deploymentId) && group.addressable !== false);
  const model = groups.find((group) => !group.publicModelId.startsWith('aa/')).publicModelId;
  const authority = retainAuthorityClosure(compiled, groups.filter((group) => group.publicModelId === model).map((group) => group.groupId));
  const credentials = fixtureCredentials(authority, 'test-only');
  return async (language, fidelity, api, stream, input = controls[api], canonical = false) => {
    const command = {
      operation: `${canonical ? '' : 'native.'}${api}.${stream ? 'stream' : 'create'}`, input: { model, ...input },
      providers: [providerId], credentials, fidelity, observeFidelity: true,
      fixtures: [nativeFixture({ dialect: operations[0].providerDialectId, upstreamModelId }, stream, 'off-answer')],
    };
    if (language.endsWith('-remote')) {
      const server = await startNativeGateway({ ...command, authority });
      try {
        const result = await consume(language.split('-')[0], {
          operation: command.operation, input: command.input, fidelity,
          gateway: { baseUrl: server.baseUrl, apiKey: server.apiKey },
        });
        return { ...result, requests: server.requests };
      } finally { await server.close(); }
    }
    return language === 'gateway'
      ? consumeGateway({ ...command, authority, nativeHeaders: { 'x-tokedex-fidelity-policy': fidelity } })
      : consume(language, command);
  };
}

// The Messages switch is independent of the positive output efforts. Use the
// shipped route so the regression catches a lost catalogue fact or SDK port.
const switched = route(compiled.deployments.find((deployment) =>
  deployment.native?.messagesWire?.disabledThinking === 'accepted' && deployment.providerId === 'alibaba'));
const defaultDeployment = compiled.deployments.find((deployment) => deployment.operations.some((operation) =>
  operation.effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'behavior.chat.reasoning-off-by-default.v1')));
const byDefault = route(defaultDeployment);

// Keep the first and last hosts' distinct upstream names observable. Only
// the middle host requires a positive effort, even under best effort.
const providerOrder = ['fireworks', 'kimi', 'togetherai'];
const retryGroup = compiled.deploymentGroups.find((group) => group.enabled && group.addressable !== false &&
  providerOrder.every((id) => compiled.deployments.some((deployment) =>
    deployment.providerId === id && group.deploymentIds.includes(deployment.deploymentId))));
const retryAuthority = retainAuthorityClosure(compiled, compiled.deploymentGroups
  .filter((group) => group.publicModelId === retryGroup.publicModelId).map((group) => group.groupId));
const retryCredentials = fixtureCredentials(retryAuthority, 'test-only');
const [firstHost, , lastHost] = providerOrder.map((id) => retryAuthority.deployments.find((deployment) =>
  deployment.providerId === id && retryGroup.deploymentIds.includes(deployment.deploymentId)));

function dispatched(result) {
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.requests.length, 1);
  assert.match(JSON.stringify(result.result), /off-answer/);
  const report = result.fidelityReport ?? result.decisions?.[0];
  assert.deepEqual(report?.degradations ?? [], []);
  return result.requests[0].body;
}

for (const language of ['typescript', 'python', 'rust', 'gateway']) {
  for (const policy of ['strict', 'best_effort']) {
    test(`${language} preserves off across fallback and explains an incompatible pin under ${policy}`, async () => {
      for (const api of Object.keys(controls)) for (const stream of [false, true]) {
        const run = (routing) => {
          const command = {
            operation: `native.${api}.${stream ? 'stream' : 'create'}`,
            input: { model: retryGroup.publicModelId, ...controls[api] },
            credentials: retryCredentials, fidelity: policy, observeFidelity: true, ...routing,
            fixtures: [
              { status: 503, json: { error: { message: 'temporary failure' } } },
              nativeFixture({ dialect: 'openai.chat-completions', upstreamModelId: lastHost.upstreamModelId }, stream, 'off-answer'),
            ],
          };
          return language === 'gateway'
            ? consumeGateway({ ...command, authority: retryAuthority, nativeHeaders: { 'x-tokedex-fidelity-policy': policy } })
            : consume(language, command);
        };
        const result = await run({ providerOrder });
        assert.equal(result.ok, true, JSON.stringify(result.error));
        assert.match(JSON.stringify(result.result), /off-answer/);
        assert.deepEqual(result.requests.map(({ body }) => [body.model, body.reasoning_effort]),
          [[firstHost.upstreamModelId, 'none'], [lastHost.upstreamModelId, 'none']]);
        const pinned = await run({ providers: [providerOrder[1]] });
        assert.equal(pinned.ok, false);
        assert.deepEqual(pinned.requests, []);
        assert.match(pinned.error.message, /\$\.reasoning\.effort/);
      }
    });

    test(`${language} keeps the Messages off switch for all three client formats under ${policy}`, async () => {
      for (const api of Object.keys(controls)) for (const stream of [false, true]) {
        const body = dispatched(await switched(language, policy, api, stream));
        if (language !== 'gateway') {
          const remote = dispatched(await switched(`${language}-remote`, policy, api, stream));
          assert.deepEqual(remote.thinking, body.thinking);
          assert.equal(remote.output_config?.effort, undefined);
        }
        assert.deepEqual(body.thinking, { type: 'disabled' });
        assert.equal(body.output_config?.effort, undefined);
        assert.equal(body.reasoning_effort, undefined);
      }
    });

    test(`${language} rechecks the verified default on a tool follow-up under ${policy}`, async () => {
      const followUp = { reasoning_effort: 'none', messages: [
        ...messages,
        { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'call_lookup', function: { name: 'lookup', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call_lookup', content: 'answer' },
      ] };
      for (const stream of [false, true]) {
        const body = dispatched(await byDefault(language, policy, 'chat.completions', stream));
        assert.equal(body.reasoning_effort, undefined);
        assert.equal(body.enable_thinking, undefined);
        const instruction = 'Work only in the current repository.';
        const prompts = {
          messages: { system: instruction },
          'chat.completions': { messages: [{ role: 'system', content: instruction }, ...messages] },
          responses: { instructions: instruction },
        };
        for (const api of Object.keys(controls)) {
          const sent = dispatched(await byDefault(language, policy, api, stream, { ...controls[api], ...prompts[api] }));
          assert.deepEqual(sent.messages.map(m => m.content), [instruction, messages[0].content]);
          assert.ok(['system', 'developer'].includes(sent.messages[0].role));
          assert.equal(sent.messages[1].role, 'user');
          assert.equal(sent.reasoning_effort, undefined);
          assert.equal(sent.enable_thinking, undefined);
          assert.equal(sent.chat_template_kwargs?.enable_thinking, undefined);
        }
        if (language !== 'gateway') {
          // Check the role inside canonical instructions before relying on the default.
          const first = dispatched(await byDefault(language, policy, 'responses', stream, {
            ...controls.responses, instructions: [{ type: 'message', role: 'developer', content: instruction }],
          }, true));
          assert.deepEqual(first.messages.map(m => m.content), [instruction, messages[0].content]);
          const prior = await byDefault(language, policy, 'responses', stream, {
            ...controls.responses, instructions: [{ type: 'message', role: 'assistant', assistantMessageId: 'prior', content: 'Earlier' }],
          }, true);
          assert.equal(prior.ok, false);
          assert.deepEqual(prior.requests, []);
          assert.match(JSON.stringify(prior.error), /thinking|reasoning/i);
        }
        const rejected = await byDefault(language, policy, 'chat.completions', stream, followUp);
        assert.equal(rejected.ok, false);
        assert.match(JSON.stringify(rejected.error), /thinking|reasoning/i);
        assert.deepEqual(rejected.requests, []);
      }
    });
  }
}

for (const language of ['typescript', 'python', 'rust']) {
  for (const policy of ['strict', 'best_effort']) {
    for (const source of ['host', 'openai']) {
      test(`${language} checks the effective ${source} Chat options before relying on reasoning off by default under ${policy}`, async () => {
        const namespace = source === 'host' ? defaultDeployment.providerId : source;
        const override = { chat_template_kwargs: { enable_thinking: true } };
        for (const stream of [false, true]) {
          const rejected = await byDefault(language, policy, 'responses', stream, {
            ...controls.responses, providerOptions: { other: { [namespace]: override } },
          }, true);
          assert.deepEqual(rejected.requests.map(({ body }) => body), []);
          assert.equal(rejected.ok, false);
          assert.match(JSON.stringify(rejected.error), /thinking|reasoning/i);
          if (namespace === 'openai') {
            // The compatible provider can merge OpenAI fields into an empty host bag.
            const other = { [defaultDeployment.providerId]: {} };
            const merged = await byDefault(language, policy, 'responses', stream, {
              ...controls.responses, providerOptions: { other: { ...other, openai: override } },
            }, true);
            assert.equal(merged.ok, false);
            assert.deepEqual(merged.requests, []);
            assert.match(JSON.stringify(merged.error), /thinking|reasoning/i);
            const body = dispatched(await byDefault(language, policy, 'responses', stream, {
              ...controls.responses, providerOptions: { other },
            }, true));
            assert.equal(body.chat_template_kwargs, undefined);
          }
        }
      });
    }
  }
}
