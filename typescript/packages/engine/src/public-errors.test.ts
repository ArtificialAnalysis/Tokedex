import assert from 'node:assert/strict';
import { test } from 'vitest';
import { PUBLIC_ERROR_CODES, PUBLIC_ERRORS } from './public-errors.js';

// Written from the approved code table, not from the registry: a changed
// status, host or retry claim fails here until the table changes too.
const TABLE: Readonly<Record<string, readonly [status: number, hosts: 'G' | 'W' | 'GW']>> = {
  invalid_request: [400, 'GW'], invalid_json: [400, 'GW'], previous_response_unsupported: [400, 'GW'],
  invalid_api_key: [401, 'GW'], budget_exceeded: [402, 'G'], permission_denied: [403, 'GW'], price_unavailable: [403, 'G'],
  key_expired: [403, 'G'], key_disabled: [403, 'G'], key_suspended: [403, 'G'], policy_not_approved: [403, 'W'],
  not_found: [404, 'GW'], model_not_found: [404, 'GW'], previous_response_not_found: [404, 'GW'], method_not_allowed: [405, 'W'],
  write_conflict: [409, 'GW'], request_too_large: [413, 'GW'], continuation_too_large: [413, 'GW'], continuation_ceiling_reached: [413, 'GW'],
  unsupported_media_type: [415, 'W'], unsupported: [422, 'GW'], provider_not_served: [422, 'G'], rate_limited: [429, 'GW'], request_cancelled: [499, 'W'],
  internal_error: [500, 'GW'], configuration_error: [500, 'GW'], fidelity_report_unavailable: [500, 'GW'],
  provider_configuration_error: [502, 'GW'], invalid_upstream_response: [502, 'GW'], provider_unavailable: [503, 'GW'],
  router_unavailable: [503, 'GW'], continuation_capacity: [503, 'GW'], continuation_unavailable: [503, 'GW'], limits_unavailable: [503, 'G'],
  authorization_unavailable: [503, 'W'], release_not_ready: [503, 'W'], provider_timeout: [504, 'GW'],
};

// Sending the same request again can succeed. The OpenAI and Anthropic SDKs
// retry 408, 409, 429 and every 5xx whatever this says, so a false here on a
// 5xx is a claim about the failure, not about what those clients do.
const RETRYABLE = new Set(['write_conflict', 'rate_limited', 'invalid_upstream_response', 'provider_unavailable', 'continuation_unavailable', 'limits_unavailable', 'authorization_unavailable', 'release_not_ready', 'provider_timeout']);

test('every public code has the approved status, hosts and retry claim', () => {
  assert.deepEqual([...PUBLIC_ERROR_CODES].sort(), Object.keys(TABLE).sort());
  for (const code of PUBLIC_ERROR_CODES) {
    const [status, hosts] = TABLE[code]!;
    const entry = PUBLIC_ERRORS[code];
    assert.equal(entry.status, status, code);
    assert.deepEqual(entry.hosts, hosts === 'GW' ? ['gateway', 'worker'] : hosts === 'G' ? ['gateway'] : ['worker'], code);
    assert.equal(entry.retryable, RETRYABLE.has(code), code);
    assert.ok(entry.message.length > 0 && entry.fix.length > 0, code);
  }
});

test('dialect types follow the status class', () => {
  for (const code of PUBLIC_ERROR_CODES) {
    const { status, openAiType, anthropicType } = PUBLIC_ERRORS[code];
    if (status === 429) assert.deepEqual([openAiType, anthropicType], ['rate_limit_error', 'rate_limit_error'], code);
    else if (status === 500) assert.deepEqual([openAiType, anthropicType], ['server_error', 'api_error'], code);
    else if (status > 500) assert.deepEqual([openAiType, anthropicType], ['api_error', 'api_error'], code);
    else if (status === 402) assert.deepEqual([openAiType, anthropicType], ['insufficient_quota', 'billing_error'], code);
    else assert.equal(openAiType, 'invalid_request_error', code);
  }
});
