import { echoRefusal } from '../../../../../../conformance/parity/compatibility/refusals.mjs';

const messagesSchema = /\$\.output_config\.format\.schema\b/u;

// Match the part of the public request the gateway refused. The embedded
// error type, path and feature may carry it separately from the message.
function refusedFeature(message) {
  const declaration = /tools\[(\d+)\] of type "([^"]+)"/u.exec(message);
  if (declaration) return { name: declaration[2], index: Number(declaration[1]) };
  const reasons = [
    ['streaming', /streaming/u],
    ['foreign thinking', /cannot replay reasoning state from another provider or model/u],
    ['unsigned thinking', /requires a signature on thinking blocks/u],
    ['redacted state', /redacted reasoning/u],
    ['signed state', /signed reasoning|\.providerState/u],
    ['file reference', /file reference|\.source/u],
    ['document', /document input/u],
    ['audio', /audio input/u],
    ['image', /image input/u],
    ['video', /video input/u],
    ['parallel calls', /parallelToolCalls/u],
    ['tool choice', /\.toolChoice/u],
    ['effort', /reasoning effort|\.reasoning|reasoning control/u],
    ['function', /function tools/u],
    ['cache', /prompt cache/u],
    ['search', /web search|web_search/u],
    ['Messages schema', messagesSchema],
    ['format', /\.text\.format/u],
    ['custom', /\.tools/u],
    ['compaction', /\.input/u],
  ];
  return { name: reasons.find(([, pattern]) => pattern.test(message))?.[0] };
}

const diagnostics = {
  streaming: /streaming/i,
  'foreign thinking': /foreign signed reasoning item|(?:thinking|reasoning state) from another/i,
  'unsigned thinking': /unsigned thinking/i,
  'redacted state': /redacted/i,
  'signed state': /signed|signature|\.providerState/i,
  'file reference': /file[ _.-]reference|\.source/i,
  document: /document|pdf|input[ _.-]file/i,
  image: /\bimage\b|image_input/i,
  video: /\bvideo\b|video_input/i,
  audio: /\baudio\b|audio_input/i,
  'parallel calls': /parallel[_ .-]?tool/i,
  'tool choice': /tool[_ .-]?choice|forced[_ .-]?tool/i,
  effort: /reasoning|thinking|effort/i,
  function: /function|tools\.function-roundtrip/i,
  cache: /cache[- ._]breakpoint|prompt.?cache/i,
  search: /web[- ._]?search|tools\.cached-web-search/i,
  'Messages schema': messagesSchema,
  format: /json|text\.format|structured.output/i,
  custom: /\bcustom\b|custom_tool/i,
  compaction: /compaction|encrypted|continuation[.-]provider-state/i,
  code_interpreter: /code.?(?:interpreter|execution)/i,
  image_generation: /image.?(?:generation|generate)/i,
  tool_search: /tool.?search/i,
  namespace: /namespace/i,
};

export function refusalMismatch(g, error) {
  if (!error) return 'missing error';
  const { kind, phase } = error;
  if (g.status === 400 && g.attempts.length && g.error.code === 'invalid_request')
    return (kind === 'Provider' || kind === 'BadRequestError') &&
      (error.status === 400 || error.subkind === 'BadRequest') ? undefined : 'expected controlled provider rejection';
  if (g.status === 404) return kind === 'NotFound' ? undefined : 'expected unavailable model';
  if (g.error.code === 'provider_unavailable') {
    if (g.status === 503)
      return (kind === 'Provider' || kind === 'ServerError') &&
        (error.status === 503 || error.subkind === 'ServiceUnavailable')
        ? undefined
        : 'expected retryable 503';
    return ['NetworkError', 'Network'].includes(kind) ? undefined : 'expected interrupted stream';
  }
  if (g.attempts.length)
    return kind === 'FidelityError' && phase === 'response' ? undefined : 'expected response fidelity error';
  if (
    !['UnsupportedRequest', 'CapabilityUnsupported', 'FidelityError'].includes(kind) ||
    (phase && phase !== 'request')
  )
    return 'expected unsupported request';
  if (g.error.message === echoRefusal) {
    const issue = error.issues?.[0];
    if (kind !== 'FidelityError' || phase !== 'request' || error.issues?.length !== 1 ||
      issue?.path !== '$.messages' || issue.code !== 'provider.degradation.chat.reasoning_echo_omitted' ||
      issue.feature !== 'unsigned assistant reasoning echo')
      return 'missing Chat reasoning echo refusal';
    return;
  }
  const { name, index } = refusedFeature(g.error.message);
  if (!name) return 'unrecognised gateway refusal';
  if (error.publicTool) {
    if (index !== undefined && (error.publicTool.type !== name || error.publicTool.index !== index))
      return 'wrong tool';
    if (index !== undefined) return;
  }
  // A caller tool index identifies the original declaration even if a
  // projected request would have given it a different name.
  const positions = [error.path, ...(error.issues ?? []).map((issue) => issue.path)].flatMap((path) => {
    const match = /^\$\.tools\[(\d+)\]/u.exec(path);
    return match ? [Number(match[1])] : [];
  });
  if (index !== undefined && positions.length) return positions.includes(index) ? undefined : 'wrong tool';
  const details = [
    error.message,
    error.code,
    error.scope,
    error.publicReason,
    error.path,
    ...(error.issues ?? []).flatMap((issue) => [issue.path, issue.code, issue.feature, issue.reason]),
  ].join(' ');
  if (!diagnostics[name]?.test(details)) return 'missing ' + name + ' refusal';
}
