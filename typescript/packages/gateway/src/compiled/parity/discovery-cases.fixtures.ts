// Model discovery, inference-key limits, typed parsing and Gemini model
// selectors. Converted from the node:test differential's "gateway-mode clients
// preserve model discovery and all native HTTP dialects", "typed parsing uses
// the gateway Responses contract in both modes" and "embedded limits match an
// unmanaged gateway with no inference-key authority".
/* eslint-disable @typescript-eslint/no-explicit-any -- authorities and cases are plain JSON */
import assert from 'node:assert/strict';

import { sealArtifact } from '@tokedex/provider-configuration';

import { limitsModel } from '../../limits/limits.fixtures.js';

import type { Family } from './corpus.fixtures.js';
import type { Authority, NativeData } from './authority.fixtures.js';
import type { ReferenceRun } from './gateway.fixtures.js';
import { nativeFixture } from './upstream.fixtures.js';

const unseal = ({ revision: _revision, contentDigest: _digest, ...value }: any) => value;
const extend = (authority: Authority, groups: readonly any[]): Authority =>
  sealArtifact('compiled-provider-configuration.v1', { ...unseal(authority), deploymentGroups: [...authority.deploymentGroups, ...groups] } as never);

/** The structured-output format each SDK derives from its `{ ready: boolean }` type. */
export const READY_FORMAT = {
  type: 'json_schema', name: 'response', strict: true,
  schema: { type: 'object', properties: { ready: { type: 'boolean' } }, required: ['ready'], additionalProperties: false },
};

/** Gemini public model ids the route grammar admits or refuses. */
const SELECTORS = [
  { model: '.', accepted: false }, { model: '..', accepted: false },
  { model: 'vendor/model', accepted: true }, { model: 'café-model', accepted: false },
  { model: 'vendor/model.v1.2', accepted: true },
];

export interface ExtraFamily extends Family {
  /** The authority these cases serve, by name, when it is not the native one. */
  readonly authority?: { readonly name: string; readonly build: (data: NativeData) => Authority };
}

/** Model ids are configured addresses, not identities the host mints. */
const publicModels = (authority: Authority): string[] => [...new Set<string>(authority.deploymentGroups.map((group: any) => group.publicModelId))].sort();

const WRONG_KEY = { authorization: 'Bearer tokedex_vk_01J0000000000000000000000X_unknown' };

export const DISCOVERY_FAMILIES: readonly ExtraFamily[] = [
  {
    family: 'discovery', modes: ['embedded', 'gateway-client'],
    test: 'gateway-mode clients preserve model discovery and all native HTTP dialects',
    cases: ({ authority }) => [
      // Discovery reports reviewed Batch readiness, which an embedded Router has once it can sign receipts.
      { name: 'model discovery', operation: 'models.discover', input: {}, fixtures: [], accepted: true, calls: 0, supplied: publicModels(authority), router: { batch: { receiptSecret: 'obvious-offline-receipt-secret' } } },
      { name: 'model list', operation: 'models.list', input: {}, fixtures: [], accepted: true, calls: 0, supplied: publicModels(authority), router: { batch: { receiptSecret: 'obvious-offline-receipt-secret' } } },
    ],
  },
  {
    // An embedded Router has no inference key to refuse.
    family: 'discovery', modes: ['gateway-client'],
    test: 'gateway-mode clients preserve model discovery and all native HTTP dialects',
    cases: () => ['models.discover', 'models.list'].map((operation) => ({
      name: `${operation} refuses an unknown inference key`, operation, input: {}, fixtures: [], accepted: false, errorStatus: 401, nativeHeaders: WRONG_KEY,
    })),
  },
  {
    family: 'limits', modes: ['embedded', 'gateway-client'],
    test: 'embedded limits match an unmanaged gateway with no inference-key authority',
    cases: () => [{ name: 'limits without user management', operation: 'limits.retrieve', input: {}, fixtures: [], accepted: false, errorStatus: 404 }],
  },
  {
    // An embedded Router has no inference key, so only a gateway client reads managed limits.
    family: 'limits', modes: ['gateway-client'],
    test: 'discovery and limits preserve the gateway inference key’s visibility and current usage',
    cases: () => [
      { name: 'limits of a managed inference key', operation: 'limits.retrieve', input: {}, fixtures: [], accepted: true, calls: 0, gateway: 'user-management' },
      // A billed request spends one of the key's 60 requests a minute; every client reads the same current usage.
      { name: 'limits after a billed request', accepted: true, calls: 0, gateway: 'user-management', fixtures: [],
        steps: [
          { operation: 'generate_content.create', input: { model: limitsModel().model, contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } },
          { operation: 'limits.retrieve', input: {} },
        ],
        checkGateway: ({ results }: ReferenceRun) => assert.equal((results[1] as any).rate_limits[0].remaining, 59) },
    ],
  },
  {
    family: 'parse', modes: ['embedded', 'gateway-client'],
    test: 'typed parsing uses the gateway Responses contract in both modes',
    authority: { name: 'native-parse', build: ({ authority }) => extend(authority, [
      { ...authority.deploymentGroups.find((row: any) => row.clientDialectId === 'anthropic.messages'), groupId: 'fixture-only-messages', publicModelId: 'fixture-only-messages' },
    ]) },
    cases: ({ cells }) => {
      const cell = cells.find((row: any) => row.name === 'responses' && row.clientDialect === row.dialect);
      return [cell.model, 'fixture-only-messages'].map((model) => ({
        name: `typed parsing on ${model}`, cell, operation: 'responses.parse', accepted: model === cell.model,
        input: { model, input: 'Report readiness.', store: false, max_output_tokens: 64, text: { format: READY_FORMAT } },
        fixtures: model === cell.model ? [nativeFixture(cell, false, '{"ready":true}')] : [],
      }));
    },
  },
  {
    family: 'gemini-selectors', modes: ['embedded', 'gateway-client'],
    test: 'gateway-mode clients preserve model discovery and all native HTTP dialects',
    authority: { name: 'native-selectors', build: ({ authority, geminiCell }) => {
      const gemini = authority.deploymentGroups.find((group: any) => group.publicModelId === geminiCell.model && group.clientDialectId === 'google.generate-content');
      return extend(authority, SELECTORS.map(({ model }, index) => ({ ...gemini, groupId: `fixture-selector-${index}`, publicModelId: model })));
    } },
    cases: ({ geminiCell: cell }) => SELECTORS.flatMap(({ model, accepted }) => [false, true].map((stream) => ({
      name: `Gemini installed selector ${model} ${stream ? 'stream' : 'create'}`, cell, accepted,
      operation: `generate_content.${stream ? 'stream' : 'create'}`,
      input: { model, contents: [{ role: 'user', parts: [{ text: 'Reply ready.' }] }], task_type: 'general' },
      fixtures: accepted ? [nativeFixture(cell, stream)] : [], ...(accepted ? {} : { errorStatus: 404 }),
    }))),
  },
];
