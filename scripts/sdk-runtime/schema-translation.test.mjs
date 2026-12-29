import assert from 'node:assert/strict';
import { onTestFinished, test } from 'vitest';
import { deploymentOperation } from '@tokedex/provider-configuration/group-operations';
import { getInstalledRuntime } from '@tokedex/provider-runtime-assets/installed-runtime';
import { fixtureCredentials, retainAuthorityClosure } from './authority.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { buildNativeAuthority } from './native-authority.mjs';
import { closeConsumers, consume } from './parity.mjs';

const closed = {
  type: 'object', properties: { project: { type: 'string' } }, required: ['project'], additionalProperties: false,
};
const optional = { ...closed, required: [] };
const omitted = { type: 'object', properties: closed.properties, additionalProperties: false };
const open = { ...closed, additionalProperties: true };
const property = (project, rest = {}) => ({ ...closed, properties: { project }, ...rest });
const area = { ...closed, properties: { parent: { anyOf: [{ $ref: '#/$defs/area' }, { type: 'null' }] } }, required: ['parent'] };
// Whether each host kind is asked to enforce the schema: Chat, then Responses.
const shapes = [
  [property({ $ref: '#/$defs/name' }, { $defs: { name: closed } }), true, true],
  [property({ anyOf: [{ type: 'string', enum: ['a'] }, { type: 'null' }], title: 'Project', default: null }), true, true],
  [property({ type: 'array', items: { type: 'string', format: 'date', maxLength: 10 }, minItems: 1 }), true, true],
  [property({ type: ['number', 'null'], exclusiveMinimum: 0 }), true, true],
  [property({ type: 'number', multipleOf: 0.5 }), false, true],
  [property({ $ref: '#/$defs/area' }, { $defs: { area } }), false, true],
  [property({ anyOf: [{ $ref: '#' }, { type: 'null' }] }), false, true],
  [property({ type: 'string', format: 'uri' }), false, false],
  [property({ type: 'array', items: { type: 'string' }, uniqueItems: true }), false, false],
  [property({ type: 'array' }), false, false],
  [property({ type: ['array', 'null'], items: { type: 'object', properties: { name: { type: 'string' } } } }), false, false],
  [property({ $ref: '#/$defs/missing' }), false, false],
  [property({ ...closed, additionalProperties: undefined }), false, false],
].map(([schema, ...rest]) => [JSON.parse(JSON.stringify(schema)), ...rest]);
const schemaLoss = 'provider.degradation.output.json_schema_unhonoured';

function replay(authority, cell, providers) {
  const credentials = fixtureCredentials(authority, 'test-only');
  return async (language, schema, fidelity, stream) => {
    const command = {
      authority, credentials, providers, fidelity, observeFidelity: true,
      operation: `native.messages.${stream ? 'stream' : 'create'}`,
      input: {
        model: cell.model, messages: [{ role: 'user', content: 'Name the project.' }], max_tokens: 2048,
        output_config: { format: { type: 'json_schema', schema } },
      },
      fixtures: [nativeFixture(cell, stream, schema === closed ? '{"project":"sample"}' : '{}')],
    };
    return language === 'gateway'
      ? consumeGateway({ ...command, nativeHeaders: fidelity && { 'x-tokedex-fidelity-policy': fidelity } })
      : consume(language, command);
  };
}

// Keep the real named model's Group, with the provider pinned as a caller would pin it.
function named(compiled, deployment, providers = [deployment.providerId]) {
  const groups = compiled.deploymentGroups.filter((group) => group.enabled && group.addressable !== false &&
    !group.publicModelId.startsWith('aa/') && group.deploymentIds.includes(deployment.deploymentId));
  const model = groups.find((group) => group.clientDialectId === 'anthropic.messages').publicModelId;
  const authority = retainAuthorityClosure(compiled, groups.filter((group) => group.publicModelId === model).map((group) => group.groupId));
  return replay(authority, {
    model, dialect: deploymentOperation(deployment).providerDialectId, upstreamModelId: deployment.upstreamModelId,
  }, providers);
}

function delivered(result, schema, strict, label, loss = undefined) {
  assert.ok(result.ok, `${label} ${JSON.stringify(result.error)}`);
  assert.equal(result.requests.length, 1, label);
  const body = result.requests[0].body;
  const format = body.response_format?.json_schema ?? body.text?.format ?? body.output_config?.format;
  assert.deepEqual(format?.schema ?? body.generationConfig?.responseJsonSchema, schema, label);
  assert.equal(format?.strict, strict, label);
  const report = result.fidelityReport ?? result.decisions?.[0];
  const losses = report?.degradations ?? [];
  assert.deepEqual(losses.map(({ code, path, action }) => [code, path, action]),
    loss ? [[schemaLoss, loss, 'forward_unhonoured']] : [], label);
}

function refused(result, label, reason = /additionalProperties.*required/u) {
  assert.equal(result.ok, false, label);
  assert.deepEqual(result.requests, [], label);
  assert.match(result.error.message, /\$\.output_config\.format\.schema/u, label);
  assert.match(result.error.message, reason, label);
}

test('Messages schema enforcement survives translation without narrowing the schema', async () => {
  onTestFinished(closeConsumers);
  const { compiled } = getInstalledRuntime();
  const { authority, cells } = await buildNativeAuthority({ compiled });
  const languages = ['python', 'rust', 'gateway', 'typescript'];
  for (const name of ['chat', 'responses', 'messages', 'google']) {
    const cell = cells.find((entry) => entry.name === name && entry.clientDialect === 'anthropic.messages');
    assert.ok(cell, `Messages to ${name} needs a fixture`);
    const needsSwitch = name === 'chat' || name === 'responses';
    // A Responses host reads an omitted flag as true and refuses optional fields.
    const unflagged = name === 'responses' ? false : undefined;
    const send = replay(authority, cell);
    for (const language of languages) {
      for (const fidelity of ['strict', 'best_effort']) for (const stream of [false, true]) {
        const label = `${language} ${name} ${fidelity} stream=${stream}`;
        delivered(await send(language, closed, fidelity, stream), closed, needsSwitch ? true : undefined, label);
        const result = await send(language, optional, fidelity, stream);
        if (needsSwitch && fidelity === 'strict') refused(result, label);
        else delivered(result, optional, unflagged, label, needsSwitch ? '$.text.format.schema' : undefined);
      }
      if (needsSwitch) {
        delivered(await send(language, omitted, undefined, false), omitted, unflagged, language, '$.text.format.schema');
        for (const [schema, chat, responses] of shapes) {
          const label = `${language} ${name} ${JSON.stringify(schema)}`;
          if (name === 'chat' ? chat : responses) delivered(await send(language, schema, 'strict', false), schema, true, label);
          else {
            refused(await send(language, schema, 'strict', false), label);
            delivered(await send(language, schema, 'best_effort', false), schema, unflagged, label, '$.text.format.schema');
          }
        }
        for (const schema of [open, { ...closed, required: ['other'] }, { ...closed, $defs: { open } }]) {
          refused(await send(language, schema, 'strict', false), language);
        }
      }
    }
  }

  // Chat reads an omitted flag as false, so a Responses host has to be told.
  const chat = cells.find((entry) => entry.name === 'responses' && entry.clientDialect === 'openai.chat-completions');
  assert.ok(chat, 'Chat to responses needs a fixture');
  for (const language of languages) for (const [schema, flag] of [[optional, false], [closed, undefined]]) {
    const command = { authority, credentials: fixtureCredentials(authority, 'test-only'), observeFidelity: true, operation: 'native.chat.completions.create',
      input: { model: chat.model, messages: [{ role: 'user', content: 'Name the project.' }], response_format: { type: 'json_schema', json_schema: { name: 'project', schema } } },
      fixtures: [nativeFixture(chat, false, '{}')] };
    const result = language === 'gateway' ? await consumeGateway(command) : await consume(language, command);
    delivered(result, schema, flag, `${language} chat to responses`);
  }

  for (const [provider, rule] of [['fireworks', 'without-strict'], ['cerebras', 'with-strict']]) {
    const deployment = compiled.deployments.find((row) => row.enabled && row.providerId === provider &&
      deploymentOperation(row).optionalSchemaProperties === rule);
    assert.ok(deployment, `${provider} has reviewed optional field support`);
    const send = named(compiled, deployment);
    for (const language of languages) {
      const label = `${language} ${provider}`;
      for (const stream of [false, true]) {
        const schema = stream ? optional : omitted;
        delivered(await send(language, schema, 'strict', stream), schema, rule === 'with-strict' ? true : undefined, label);
      }
      refused(await send(language, open, 'strict', false), label);
      delivered(await send(language, open, 'best_effort', false), open, undefined, label, '$.text.format.schema');
    }
  }

  // A host that refuses a date in a strict schema gets it without the flag.
  const limited = compiled.deployments.find((row) => row.enabled && deploymentOperation(row).strictSchemaRefuses?.includes('date'));
  assert.ok(limited, 'A deployment refuses the date format');
  const dated = property({ type: 'string', format: 'date' });
  const sendDate = named(compiled, limited);
  for (const language of languages) {
    delivered(await sendDate(language, dated, 'best_effort', false), dated, undefined, `${language} date`, '$.text.format.schema');
    refused(await sendDate(language, dated, 'strict', false), `${language} date`);
    delivered(await sendDate(language, closed, 'strict', false), closed, true, `${language} without a date`);
  }

  // The exact member takes precedence even when an unverified one is first.
  const verified = compiled.deployments.find((row) => row.enabled && deploymentOperation(row).optionalSchemaProperties === 'with-strict');
  const first = compiled.deployments.find((row) => row.enabled && row.modelId === verified.modelId &&
    deploymentOperation(row).providerDialectId === 'openai.chat-completions' && !deploymentOperation(row).optionalSchemaProperties &&
    deploymentOperation(row).reviewedDegradationApprovals?.some((rule) => rule.degradationId === 'forward-unverified-json-schema'));
  assert.ok(first, 'The verified model needs another Chat provider that only forwards optional schemas');
  // A provider pin can still leave other compatible providers to suggest.
  // The gateway must identify the schema that disqualified the pinned one.
  const pinned = named(compiled, verified, [first.providerId]);
  for (const language of languages) {
    const result = await pinned(language, optional, 'strict', false);
    refused(result, language + ' provider pin');
    if (language === 'gateway') assert.ok(result.error.message.includes(verified.providerId));
  }
  const preferExact = named(compiled, verified, [first.providerId, verified.providerId]);
  for (const language of languages) for (const fidelity of ['strict', 'best_effort']) {
    delivered(await preferExact(language, optional, fidelity, false), optional, true, `${language} prefer exact under ${fidelity}`);
  }

  // A provider that ignores every schema still owes the original, broader disclosure.
  const unhonoured = named(compiled, compiled.deployments.find((row) => row.enabled &&
    deploymentOperation(row).providerDialectId === 'anthropic.messages' &&
    compiled.deploymentGroups.some((group) => group.enabled && group.clientDialectId === 'anthropic.messages' &&
      group.deploymentIds.length === 1 && group.deploymentIds.includes(row.deploymentId)) &&
    deploymentOperation(row).reviewedDegradationApprovals?.some((rule) => rule.clientDialectId === 'anthropic.messages' &&
      rule.degradationId === 'forward-unhonoured-json-schema')));
  for (const language of languages) {
    delivered(await unhonoured(language, optional, 'best_effort', false), optional, undefined, language, '$.text.format.type');
    refused(await unhonoured(language, closed, 'strict', false), language, /choose a provider.*schema/iu);
  }

  // Permission to forward an unverified schema never grants missing schema support.
  const unsupported = compiled.deployments.find((row) => row.enabled &&
    deploymentOperation(row).providerDialectId === 'openai.chat-completions' &&
    !deploymentOperation(row).effectiveBehaviorBindings.some((binding) => binding.behaviorContractId === 'chat.output.json-schema'));
  const send = named(compiled, unsupported);
  for (const language of languages) {
    refused(await send(language, optional, 'best_effort', false), language, /choose a provider.*schema/iu);
  }
});
