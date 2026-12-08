// Upstream error envelopes only. A generic missing model, bad request, local timeout or
// unrecognized stream error cannot establish who caused the failure.
import { nativeFrames } from './live-support.mjs';

const capacity = (reason) => ({ disposition: 'capacity', reason });
const unavailable = (reason) => ({ disposition: 'provider-unavailable', reason });

export function providerSignal(provider, request, streamed) {
  if (!request) return undefined;
  const status = request.status ?? request.nativeResponse?.status;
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
    // https://console.groq.com/docs/changelog and https://console.groq.com/docs/tool-use
    if (status === 529 && error.type === 'overloaded_error') return capacity('the provider reported overload');
    if (status === 402 && error.type === 'billing_error') return unavailable('the provider reported a billing error');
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
