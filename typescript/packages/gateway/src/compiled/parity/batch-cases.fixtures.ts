// The Batch lifecycle through the gateway and every Batch client: submission
// (with its multipart upload), polling, each result file and cancellation, and
// the refusals before any provider request. Converted from
// scripts/sdk-runtime/batch-gateway.test.mjs ("three public Batch clients
// preserve the actual gateway lifecycle and result bytes").
/* eslint-disable @typescript-eslint/no-explicit-any -- authorities and cases are plain JSON */
import assert from 'node:assert/strict';

import { retainAuthorityClosure } from './authority.fixtures.js';
import { qualificationAuthority } from './catalogue.fixtures.js';
import type { ExtraFamily } from './discovery-cases.fixtures.js';
import type { DifferentialFamily } from './differential-cases.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { nativeFixture } from './upstream.fixtures.js';

const RECEIPTS = { batch: { receiptSecret: 'obvious-fixture-receipt' } };

let selected: { cell: any; authority: any } | undefined;
/** A reviewed OpenAI Responses deployment with native Batch support, alone in its authority. */
function batchCell(): { cell: any; authority: any } {
  if (selected !== undefined) return selected;
  const { authority, cells } = qualificationAuthority();
  const cell = cells.find((row) => row.providerId === 'openai' && row.dialect === 'openai.responses'
    && authority.deployments.find((deployment: any) => deployment.deploymentId === row.deploymentId)?.nativeBatch?.status === 'supported');
  assert.ok(cell, 'the Batch family needs a reviewed OpenAI Responses Batch deployment');
  const groups = authority.deploymentGroups.filter((group: any) => group.publicModelId === cell.alias).map((group: any) => group.groupId);
  selected = { cell, authority: retainAuthorityClosure(authority, groups) };
  return selected;
}

export const BATCH_FAMILY: ExtraFamily = {
  family: 'batches', modes: ['embedded', 'gateway-client'],
  test: 'three public Batch clients preserve the actual gateway lifecycle and result bytes',
  authority: { name: 'batches-openai', build: () => batchCell().authority },
  cases: () => {
    const { cell } = batchCell();
    const completed = { id: 'fixture-upstream-job', status: 'completed', output_file_id: 'fixture-output-file', error_file_id: 'fixture-error-file' };
    const line = (customId: string, status: number, body: unknown) => `${JSON.stringify({
      id: `fixture-line-${customId}`, custom_id: customId, response: { status_code: status, request_id: `fixture-request-${customId}`, body }, error: null,
    })}\n`;
    const files = {
      output: line('valid-item', 200, nativeFixture(cell, false).json),
      errors: line('invalid-item', 400, { error: { type: 'invalid_request_error', code: 'integer_below_min_value', param: 'max_output_tokens', message: 'max_output_tokens is below the minimum.' } }),
    };
    const ndjson = (text: string) => ({ text, headers: { 'content-type': 'application/x-ndjson' } });
    const submission = { model: cell.alias, clientDialectId: cell.dialect, operation: 'responses', items: [
      { customId: 'valid-item', body: { input: 'Reply ready.', max_output_tokens: 64 } },
      { customId: 'invalid-item', body: { input: 'Reply ready.', max_output_tokens: -1 } },
    ] };
    const created = [{ json: { id: 'fixture-input-file' } }, { json: { id: 'fixture-upstream-job', status: 'validating' } }];
    const lifecycle = {
      name: 'lifecycle: submit, poll, read each result file and cancel', ...RECEIPTS, accepted: true, calls: 10, cell,
      steps: [
        { operation: 'batches.create', input: submission },
        { operation: 'batches.retrieve', input: { id: '$batch' } },
        { operation: 'batches.results', input: { id: '$batch' } },
        { operation: 'batches.results', input: { id: '$batch', file: 'output' } },
        { operation: 'batches.results', input: { id: '$batch', file: 'errors' } },
        { operation: 'batches.cancel', input: { id: '$batch' } },
      ],
      fixtures: [...created, { json: completed },
        { json: completed }, ndjson(files.output), { json: completed }, ndjson(files.output), { json: completed }, ndjson(files.errors),
        { json: { id: 'fixture-upstream-job', status: 'cancelling' } }],
    };
    // Malformed addresses are refused before any provider request, with the gateway's status, code and message.
    const malformed = [{ model: ' ﻿' }, { clientDialectId: '' }, { model: '🦉'.repeat(257) }, { clientDialectId: '🦉'.repeat(65) }]
      .map((override, index) => ({ name: `submission refuses malformed address ${index}`, ...RECEIPTS, cell, operation: 'batches.create',
        input: { ...submission, ...override }, accepted: false, errorStatus: 400, fixtures: [] }));
    // A job id that is no receipt of this gateway is refused before any provider request.
    const foreign = (['retrieve', 'cancel', 'results'] as const).map((operation) => ({
      name: `${operation} refuses a foreign job id`, ...RECEIPTS, cell, operation: `batches.${operation}`,
      input: { id: 'fixture-foreign-job' }, accepted: false, errorStatus: 404, fixtures: [],
    }));
    return [lifecycle, ...malformed, ...foreign];
  },
};

// ── The other Batch comparisons ──────────────────────────────────────────────
// Converted from the rest of batch-gateway.test.mjs. Its cross-process receipt,
// exact 64-bit digit and gateway body-limit tests stay consumer tests in the
// sdk-runtime project: the corpus has no fresh processes, no big-integer
// comparison and no per-case gateway limit.

/** A reviewed Batch deployment of this provider and dialect, alone in its authority with its Groups. */
function batchFixture(providerId: string, dialect: string): { cell: any; authority: any } {
  const { authority, cells } = qualificationAuthority();
  const cell = cells.find((row) => row.providerId === providerId && row.dialect === dialect
    && authority.deployments.find((deployment: any) => deployment.deploymentId === row.deploymentId)?.nativeBatch?.status === 'supported');
  assert.ok(cell, `fixture needs a reviewed ${providerId} ${dialect} Batch deployment`);
  const groups = authority.deploymentGroups.filter((group: any) => group.publicModelId === cell.alias).map((group: any) => group.groupId);
  return { cell, authority: retainAuthorityClosure(authority, groups) };
}

const BLANK = ' ﻿';
const create = (input: unknown): any => ({ operation: 'batches.create', input });
const follow = (operation: 'retrieve' | 'results' | 'cancel'): any => ({ operation: `batches.${operation}`, input: { id: '$batch' } });
const paths = (run: ReferenceRun): string[][] => run.upstream.map(({ method, url }) => [method, new URL(url).pathname]);

export const BATCH_DIFFERENTIAL_FAMILIES: readonly DifferentialFamily[] = [
  {
    family: 'batches-xai-cursor', modes: ['embedded', 'gateway-client'], test: 'xAI Batch readers follow the opaque native cursor in both modes',
    build: () => {
      const { cell, authority } = batchFixture('xai', 'openai.chat-completions');
      const first = { batch_request_id: 'first', batch_result: { response: { chat_get_completion: { id: 'fixture-response' } } } };
      const last = { batch_request_id: 'last', error_message: 'cancelled' };
      const token = 'opaque+/=';
      const submission = { model: cell.alias, operation: 'chat.completions', items: [first, last].map((row) => ({
        customId: row.batch_request_id, body: { messages: [{ role: 'user', content: 'Fixture.' }] },
      })) };
      return { authority, cases: [{
        name: 'results follow the opaque native cursor', ...RECEIPTS, cell, accepted: true, calls: 4,
        steps: [create(submission), follow('results')],
        fixtures: [{ json: { id: 'fixture-file' } }, { json: { batch_id: 'fixture-job' } },
          { json: { results: [first], pagination_token: token } }, { json: { results: [last], pagination_token: null } }],
        checkGateway: (run: ReferenceRun) => {
          assert.deepEqual(run.upstream.slice(2).map(({ url }) => Object.fromEntries(new URL(url).searchParams)), [{ limit: '100' }, { limit: '100', pagination_token: token }]);
          assert.deepEqual(run.results[1], { kind: 'inline', data: [first, last] });
        },
      }] };
    },
  },
  ...([['anthropic', 'anthropic.messages', 'messages'], ['xai', 'openai.chat-completions', 'chat.completions']] as const).map(([provider, dialect, operation]) => ({
    family: `batches-blank-${provider}`, modes: ['embedded', 'gateway-client'] as const,
    test: 'Batch clients reject blank provider job IDs and pagination cursors at the same request as the gateway',
    build: () => {
      const { cell, authority } = batchFixture(provider, dialect);
      const submission = create({ model: cell.alias, operation, items: [{ customId: 'row', body: { messages: [{ role: 'user', content: 'Ready?' }] } }] });
      const xai = provider === 'xai';
      return { authority, cases: [{
        name: xai ? 'a blank pagination cursor' : 'a blank provider job id', ...RECEIPTS, cell, accepted: false, errorStatus: 502, calls: xai ? 3 : 1,
        steps: xai ? [submission, follow('results')] : [submission],
        fixtures: xai ? [{ json: { id: 'fixture-file' } }, { json: { batch_id: 'fixture-job' } }, { json: { results: [], pagination_token: BLANK } }] : [{ json: { id: BLANK } }],
        checkGateway: ({ golden }: ReferenceRun) => assert.equal((golden.outcome as any).error?.error?.code ?? (golden.outcome as any).error?.code, 'batch_provider_error'),
      }] };
    },
  })),
  {
    family: 'batches-errors', modes: ['embedded', 'gateway-client'], test: 'Batch clients preserve definite provider errors and expose gateway file metadata',
    build: () => {
      const { cell, authority } = batchFixture('openai', 'openai.responses');
      const submission = create({ model: cell.alias, operation: 'responses', items: [{ customId: 'row', body: { input: 'Ready?' } }] });
      const uploaded = { json: { id: 'fixture-input' } };
      const job = { json: { id: 'fixture-job', output_file_id: 'fixture-output' } };
      const broken = (status: number): any => ({ status, text: '{"error":', disconnectAtByte: 2 });
      const output = '{"custom_id":"row"}\n';
      const code = (expected: string) => ({ golden }: ReferenceRun): void => assert.match(JSON.stringify(golden.outcome), new RegExp(`"${expected}"`, 'u'));
      return { authority, cases: [
        { name: 'a rejected submission deletes the input after the error stream breaks', steps: [submission],
          fixtures: [uploaded, broken(422), { json: { deleted: true } }], accepted: false, errorStatus: 502, calls: 3,
          checkGateway: (run: ReferenceRun) => { assert.deepEqual(paths(run).map(([method]) => method), ['POST', 'POST', 'DELETE']); code('batch_provider_error')(run); } },
        { name: 'an ambiguous submission retains the input', steps: [submission], fixtures: [uploaded, broken(503)], accepted: false, errorStatus: 502, calls: 2,
          checkGateway: (run: ReferenceRun) => { assert.deepEqual(paths(run).map(([method]) => method), ['POST', 'POST']); code('batch_provider_error')(run); } },
        { name: 'a missing job keeps its status after the error stream breaks', steps: [submission, follow('retrieve')],
          fixtures: [uploaded, job, broken(404)], accepted: false, errorStatus: 404, calls: 3, checkGateway: code('batch_not_found') },
        { name: 'a missing job returns before its stalled diagnostic', steps: [submission, follow('retrieve')],
          fixtures: [uploaded, job, { text: '{"error":', status: 404, stallAtByte: 2, stallMs: 10_000 }], accepted: false, errorStatus: 404, calls: 3, checkGateway: code('batch_not_found') },
        { name: 'pending results can be polled again', steps: [submission, follow('results')],
          fixtures: [uploaded, job, { json: { id: 'fixture-job', status: 'validating', output_file_id: null } }],
          accepted: false, errorStatus: 409, calls: 3, checkGateway: code('batch_results_unavailable') },
        { name: 'an absent file on a finished job remains unavailable', steps: [submission, follow('results')],
          fixtures: [uploaded, job, { json: { id: 'fixture-job', status: 'cancelled', output_file_id: null } }],
          accepted: false, errorStatus: 404, calls: 3, checkGateway: code('batch_file_unavailable') },
        { name: 'job JSON uses Fetch UTF-8 decoding for a BOM and an invalid byte in a string', steps: [submission, follow('retrieve')],
          fixtures: [uploaded, job, { base64: Buffer.concat([Buffer.from('﻿{"id":"fixture-job","status":"'), Buffer.from([0xff]), Buffer.from('"}')]).toString('base64') }],
          accepted: true, calls: 3, checkGateway: ({ results }: ReferenceRun) => assert.equal((results[1] as any).native.status, '�') },
        { name: 'a provider file retains its bytes with public download headers', steps: [submission, follow('results')],
          fixtures: [uploaded, job, job, { status: 206, text: output, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'private', 'x-provider-fixture': 'upstream' } }],
          accepted: true, calls: 4, checkGateway: ({ golden, results }: ReferenceRun) => {
            assert.deepEqual(results[1], { kind: 'file', body: output });
            const headers = (golden.exchanges.at(-1)!.response as any).headers;
            assert.deepEqual([headers['content-type'], headers['cache-control']], ['application/x-ndjson', 'no-store']);
          } },
      ].map((entry) => ({ ...entry, ...RECEIPTS, cell })) };
    },
  },
  {
    family: 'batches-google-cancel', modes: ['embedded', 'gateway-client'], test: 'Google Batch cancellation completes when the provider acknowledges before disconnecting',
    build: () => {
      const { cell, authority } = batchFixture('google', 'google.generate-content');
      return { authority, cases: [{
        name: 'cancellation acknowledged before the provider disconnects', ...RECEIPTS, cell, accepted: true, calls: 2,
        steps: [create({ model: cell.alias, operation: 'generateContent', items: [{ customId: 'row', body: { contents: [{ parts: [{ text: 'Hello' }] }] } }] }), follow('cancel')],
        fixtures: [{ json: { name: 'batches/fixture-job' } }, { text: '{}', disconnectAtByte: 1 }],
        checkGateway: ({ results }: ReferenceRun) => assert.deepEqual((results[1] as any).native, {}),
      }] };
    },
  },
  {
    // The regional upload origin is an SDK option; the gateway has no such setting.
    family: 'batches-xiaomi', modes: ['embedded'], test: 'embedded Batch clients submit a named job to the Xiaomi regional upload service',
    build: () => {
      const { cell, authority } = batchFixture('xiaomi', 'openai.chat-completions');
      const origin = 'https://batch-api-fixture.xiaomimimo.com';
      return { authority, cases: [{
        name: 'a named job through the regional upload service', reference: 'typescript', modes: ['embedded'], cell, accepted: true, calls: 2,
        batch: { receiptSecret: 'obvious-fixture-receipt', xiaomiBatchOrigin: origin },
        steps: [create({ model: cell.alias, operation: 'chat.completions', items: [{ customId: 'item', body: { messages: [{ role: 'user', content: 'Hello' }] } }] })],
        fixtures: [{ json: { id: 'input-file' } }, { json: { id: 'native-job', status: 'validating' } }],
        checkGateway: ({ upstream, results }: ReferenceRun) => {
          assert.equal((results[0] as any).native.id, 'native-job');
          assert.deepEqual(upstream.map(({ method, url }) => [method, url]), [['POST', `${origin}/v1/files`], ['POST', `${origin}/v1/batches`]]);
          assert.deepEqual(upstream[1]!.body, { name: 'tokedex', input_file_id: 'input-file', endpoint: '/v1/chat/completions', completion_window: '24h' });
        },
      }] };
    },
  },
];

