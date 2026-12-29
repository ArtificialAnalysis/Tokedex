// Upstream error envelopes only. A generic missing model, bad request, local timeout or
// unrecognized stream error cannot establish who caused the failure.
import { nativeFrames } from './live-support.mjs';

const capacity = (reason) => ({ disposition: 'capacity', reason });
const unavailable = (reason) => ({ disposition: 'provider-unavailable', reason });
const accountUnavailable = (accountReason, reason) => ({ ...unavailable(reason), accountReason });

// https://developers.openai.com/api/docs/guides/rate-limits and https://help.openai.com/en/articles/5955604-troubleshooting-api-rate-limits-and-429-errors
const openAiAccountLimits = new Set([
  'insufficient_quota', 'billing_not_active', 'credit_balance_exhausted', 'organization_usage_limit_exceeded',
  'organization_spend_limit_exceeded', 'project_spend_limit_exceeded', 'api_key_spend_limit_exceeded',
]);

// https://docs.z.ai/api-reference/api-code distinguishes depleted balances and
// expired plans from rate limits, overload and model-specific access errors.
const zaiAccountLimits = new Set(['1113', '1309', '1310', '1314', '1316', '1317', '1318', '1319', '1320', '1321']);

export function providerSignal(provider, request, streamed, upstreamModelId) {
  if (!request) return undefined;
  const status = request.status ?? request.nativeResponse?.status;
  // Only a dispatched provider response counts, never a gateway-generated 402.
  if (status === 402) return accountUnavailable('payment', 'the provider requires payment on this account');
  // RFC 9110: the selected gateway received an invalid response from its upstream.
  if (status === 502) return unavailable('the provider received an invalid upstream response');
  // https://console.groq.com/docs/errors
  if (provider === 'groq' && status === 498) return capacity('the provider exhausted its flex capacity');
  if (provider === 'anthropic' && status === 529) return capacity('Anthropic reported overload');
  if (!request.nativeResponse?.complete) return undefined;
  const inStream = streamed && status === 200;
  let frames;
  try { frames = nativeFrames(request.nativeResponse, inStream); }
  catch { return undefined; }
  for (const frame of frames.flat()) {
    // Novita returns this error at the top level of its Chat Completions body.
    if (provider === 'novita' && status === 400) {
      const rejection = frame?.error ?? frame;
      if (rejection?.type === 'invalid_request_error' && typeof rejection.message === 'string'
        && /^The model is currently unavailable\.(?: trace_id: [a-f0-9]+)?$/iu.test(rejection.message)) {
        return unavailable('Novita reported that the requested model is currently unavailable');
      }
    }
    const error = frame?.error ?? (frame?.type === 'response.failed' ? frame.response?.error : undefined);
    if (!error) continue;
    // Match the provider's own refusal, even when the gateway redacts it or another
    // host served the request. A generic 403, 404 or 529 remains ambiguous.
    if (provider === 'openai' && status === 429 && (openAiAccountLimits.has(error.code) || error.type === 'insufficient_quota')) {
      return accountUnavailable('billing-quota', 'OpenAI reported a billing or account quota limit');
    }
    if (provider === 'zai' && status === 429 && zaiAccountLimits.has(error.code)) {
      return accountUnavailable('balance-or-plan', 'Z.ai reported an exhausted balance, usage limit or expired plan');
    }
    if (typeof error.message === 'string') {
      const message = error.message;
      if (provider === 'anthropic' && status === 429
        && message.startsWith('You have reached your API usage limits: your organization has crossed its monthly API usage threshold')) {
        return accountUnavailable('monthly-limit', 'Anthropic reported that the account reached its monthly API usage limit');
      }
      if (provider === 'agnes-ng' && status === 403
        && message.startsWith("We've detected unusual activity on your account. Access has been temporarily restricted.")) {
        return accountUnavailable('restriction', 'Agnes reported a temporary account restriction');
      }
      if (provider === 'nebius' && status === 529 && message === 'System is overloaded') return capacity('Nebius reported overload');
      // https://developers.openai.com/api/docs/deprecations and https://ai.google.dev/gemini-api/docs/deprecations
      if (status === 404 && upstreamModelId) {
        if (provider === 'openai' && message.startsWith(`The model \`${upstreamModelId}\` has been deprecated,`)) {
          return unavailable('OpenAI deprecated the requested model');
        }
        if (provider === 'google' && message.startsWith(`This model models/${upstreamModelId} is no longer available to new users.`)) {
          return unavailable('Google no longer offers the requested model to new users');
        }
      }
    }
    // https://console.groq.com/docs/changelog and https://console.groq.com/docs/tool-use
    if (status === 529 && error.type === 'overloaded_error') return capacity('the provider reported overload');
    if (provider === 'groq' && [400, 404, 410].includes(status) && error.code === 'model_decommissioned') return unavailable('the provider decommissioned the requested model');
    if (provider === 'groq' && status === 400 && error.code === 'tool_use_failed' && typeof error.failed_generation === 'string') return unavailable('the provider could not parse the generated tool call');
    // https://platform.claude.com/docs/en/api/errors and https://developers.openai.com/api/docs/guides/error-codes
    if (provider === 'anthropic' && [500, 504].includes(status) && error.type === 'timeout_error') return unavailable('Anthropic timed out while processing the request');
    if (status === 500 && ['server_error', 'internal_server_error', 'api_error'].includes(error.type ?? error.code)) return unavailable('the provider reported an internal service error');
    // https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_InvokeModelWithResponseStream.html
    // https://ai.google.dev/gemini-api/docs/troubleshooting
    if (inStream && [error.code, error.type, error.status].some((code) => [
      429, 503, 529, 'overloaded_error', 'rate_limit_error', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE',
      'throttlingException', 'serviceUnavailableException',
    ].includes(code))) return capacity('the provider reported capacity exhaustion in its stream');
    if (inStream && [error.code, error.type].some((code) => ['server_error', 'api_error', 'internalServerException', 'modelTimeoutException'].includes(code))) return unavailable('the provider reported a service error in its stream');
  }
  return undefined;
}
