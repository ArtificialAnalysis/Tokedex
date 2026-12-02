// Curl-only cases: one for each route the gateway serves that no SDK method
// reaches (operations.v1.json `gatewayOnly`). They pin what each answers.
/* eslint-disable @typescript-eslint/no-explicit-any -- cases are plain JSON */
import type { NativeData } from './authority.fixtures.js';
import type { ExtraFamily } from './discovery-cases.fixtures.js';
import { PARITY_MASTER_KEY } from './gateway.fixtures.js';

const MASTER = { authorization: `Bearer ${PARITY_MASTER_KEY}` };

const route = (name: string, operation: string, accepted: boolean, extra: Record<string, unknown> = {}): any =>
  ({ name, operation, input: {}, fixtures: [], accepted, calls: 0, ...extra });

export const GATEWAY_ONLY_FAMILY: ExtraFamily = {
  family: 'gateway-only', modes: [],
  test: 'every gateway route that no SDK method reaches answers curl as pinned',
  cases: ({ geminiCell }: NativeData) => [
    route('liveness', 'gateway.healthz', true),
    route('readiness', 'gateway.readyz', true),
    route('version', 'gateway.version', true),
    route('dashboard hello', 'gateway.hello', true),
    route('Gemini model resource for an unknown model', 'gateway.models.retrieve', false, { path: '/v1/models/fixture-unknown', errorStatus: 404 }),
    route('compiled Groups for the operator', 'gateway.compiled.groups', true, { nativeHeaders: MASTER }),
    route('compiled Groups refuse an inference key', 'gateway.compiled.groups', false, { errorStatus: 403 }),
    route('compiled custom models for the operator', 'gateway.compiled.custom-models', true, { nativeHeaders: MASTER }),
    route('Batch list is not served', 'gateway.batches.list', false, { errorStatus: 404 }),
    route('Batch retrieve by POST is not served', 'gateway.batches.retrieve-post', false, { input: { id: 'fixture-batch' }, errorStatus: 404 }),
    route('Batch cancel by GET is not served', 'gateway.batches.cancel-get', false, { input: { id: 'fixture-batch' }, errorStatus: 404 }),
    route('Batch results by POST are not served', 'gateway.batches.results-post', false, { input: { id: 'fixture-batch' }, errorStatus: 404 }),
    route('file list without provider file storage', 'gateway.files.list', false, { errorStatus: 404 }),
    route('file upload without provider file storage', 'gateway.files.create', false, { errorStatus: 404 }),
    route('file deletion without a file', 'gateway.files.delete-all', false, { errorStatus: 404 }),
    route('file retrieval without provider file storage', 'gateway.files.retrieve', false, { path: '/v1/files/fixture-file', errorStatus: 404 }),
    route('file action without provider file storage', 'gateway.files.post', false, { path: '/v1/files/fixture-file', errorStatus: 404 }),
    route('file deletion without provider file storage', 'gateway.files.delete', false, { path: '/v1/files/fixture-file', errorStatus: 404 }),
    route('Gemini upload status needs POST', 'gateway.gemini-upload.get', false, { errorStatus: 404 }),
    route('Gemini upload needs the resumable protocol', 'gateway.gemini-upload.start', false, { errorStatus: 400 }),
    route('Gemini upload deletion needs POST', 'gateway.gemini-upload.delete', false, { errorStatus: 404 }),
    ...['get', 'delete', 'patch', 'put'].map((method) => route(`Gemini v1beta ${method} points to v1`, `gateway.v1beta.${method}`, false,
      { path: '/v1beta/files/fixture-file', errorStatus: 404 })),
    route('Gemini token count', 'gateway.generate_content.count_tokens', true, {
      cell: geminiCell, calls: 1, input: { model: geminiCell.model, contents: [{ role: 'user', parts: [{ text: 'Count fixture text.' }] }] },
      fixtures: [{ json: { totalTokens: 5 } }],
    }),
  ],
};
