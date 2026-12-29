import { verifyMedium, verifyDeclaration, verifyInstructions } from './semantics.mjs';
// Semantic checks shared by the offline gateway and embedded SDK reference.
// The expected request comes from the handwritten scenario, never an SDK response.
import { openAiCompatibleHost } from '@tokedex/openai-compatible';
import { image, pdf, file, video } from './requests.mjs';
import { requireProof } from './recordings.mjs';
import { checkHostedResult } from './hosted.mjs';

export function verifyAttachment(body, task, carrier) {
  const parts = (body.input ?? body.messages ?? body.contents ?? []).flatMap((m) => m.parts ?? m.content ?? []);
  const bytes = { image, file, pdf, audio: 'AA==', video }[task];
  const mime = { image: 'image/png', file: 'text/plain', pdf: 'application/pdf', audio: 'audio/wav', video: 'video/mp4' }[task];
  const url = 'data:' + mime + ';base64,' + bytes;
  const matches = parts.some((p) => {
    if (carrier === 'audio-url' || carrier === 'video-url') {
      const field = task + '_url';
      return p.type === field && p[field]?.url === url;
    }
    if (carrier === 'input-audio-data-url')
      return p.type === 'input_audio' && p.input_audio?.data === url && p.input_audio.format === undefined;
    // A text-only Chat wire joins the preceding instruction and the entire UTF-8 file.
    if (task === 'file' && typeof p === 'string')
      return p === 'Echo the proof<file name="proof.txt">\nagent file proof\n</file>';
    if (task === 'upload')
      return (
        (p.type === 'input_file' && p.file_id === 'file_proof') ||
        (p.type === 'file' && p.file?.file_id === 'file_proof') ||
        (p.type === 'document' && p.source?.type === 'file' && p.source.file_id === 'file_proof')
      );
    if (task === 'image' && p.image) return p.image.format === 'png' && p.image.source?.bytes === bytes;
    if (!carrier && p.inlineData) return p.inlineData.mimeType === mime && p.inlineData.data === bytes;
    if (task === 'audio')
      return p.type === 'input_audio' && p.input_audio?.format === 'wav' && p.input_audio.data === bytes;
    if (p.source?.type === 'base64')
      return (
        p.type === (task === 'image' ? 'image' : 'document') && p.source.media_type === mime && p.source.data === bytes
      );
    if (task === 'image')
      return (p.type === 'input_image' && p.image_url === url) || (p.type === 'image_url' && p.image_url?.url === url);
    if (p.type === 'input_file') return p.file_data === url || (p.file_data === bytes && p.mime_type === mime);
    if (p.type === 'file') return p.file?.file_data === url;
    if (task === 'file')
      return (
        (p.type === 'document' &&
          p.source?.type === 'text' &&
          p.source.media_type === mime &&
          p.title === 'proof.txt' &&
          p.source.data === 'agent file proof') ||
        (p.type === 'text' && p.text === '<file name="proof.txt">\nagent file proof\n</file>')
      );
    return false;
  });
  requireProof(matches, 'Attachment content or media type changed');
}

export function verifyControl(body, task, e, wire, client) {
  const disclosed = (suffix) =>
    e.applied === 'best_effort' && e.disclosures?.some((code) => code.endsWith('.' + suffix));
  const tool = wire === 'converse' ? body.toolConfig?.tools?.[0]?.toolSpec : body.tools?.[0];
  const json = JSON.stringify(body);
  if (client?.tools?.some((t) => t.defer_loading))
    requireProof(
      body.tools?.[1]?.defer_loading === true || disclosed('tool_deferral_omitted'),
      'Deferred tool loading changed without disclosure',
    );
  if (task === 'serial-tools')
    requireProof(
      body.parallel_tool_calls === false ||
        body.tool_choice?.disable_parallel_tool_use === true ||
        disclosed('parallel_false_unhonoured') ||
        disclosed('parallel_tool_calls_serialized'),
      'Serial tool calls weakened',
    );
  if (task === 'json-object' || task === 'json-schema') {
    const format = body.response_format ?? body.text?.format ?? body.output_config?.format;
    const google = body.generationConfig;
    // Cohere carries its schema inside json_object. On Chat Completions
    // that type alone only requests JSON and cannot prove the schema.
    const cohere = wire === 'chat' && format?.type === 'json_object';
    requireProof(
      cohere || format?.type === task.replace('-', '_') || google?.responseMimeType === 'application/json',
      'Structured output mode changed',
    );
    if (task === 'json-schema') {
      // The caller asks for enforcement on all three APIs. Messages has no
      // switch, but on Chat and Responses the schema alone is insufficient.
      if (wire === 'chat-completions' || wire === 'responses')
        requireProof((format?.json_schema ?? format)?.strict === true, 'Response schema enforcement lost');
      const schema = cohere
        ? format.json_schema
        : format?.json_schema?.schema ?? format?.schema ?? google?.responseJsonSchema;
      requireProof(
        schema?.type === 'object' && schema.properties?.note?.type === 'string' && schema.required?.includes('note'),
        'Response schema lost',
      );
    }
  }
  if (task === 'cache-breakpoint')
    requireProof(
      (body.input?.[0]?.content?.[0]?.prompt_cache_breakpoint?.mode === 'explicit' &&
        body.prompt_cache_options?.ttl === '30m') ||
        disclosed('cache_control_omitted'),
      'Cache breakpoint lost',
    );
  if (task === 'signed-history' || task === 'redacted-history') {
    requireProof(
      json.includes('prior-472') &&
        json.includes('seed-471') &&
        (json.includes(task === 'signed-history' ? 'signed-471' : 'redacted-471') ||
          disclosed('foreign_reasoning_state_dropped')),
      'Prior reasoning state lost',
    );
  }
  if (['code-interpreter', 'image-generation', 'tool-search'].includes(task))
    requireProof(tool?.type === task.replace('-', '_'), 'Hosted tool lost');
  if (task === 'hosted-choice')
    requireProof(tool?.type === 'web_search' && body.tool_choice?.type === 'web_search', 'Hosted selection lost');
  if (task === 'namespace-custom')
    requireProof(
      (tool?.name === 'files' && tool.tools?.[0]?.name === 'patch' && tool.tools[0].type === 'custom') ||
        (disclosed('tool_namespace_flattened') && json.includes('files__patch')),
      'Namespaced custom tool lost',
    );
  const fn = tool?.function ?? tool?.functionDeclarations?.[0] ?? tool;
  if (task === 'namespace')
    requireProof(
      (tool?.type === 'namespace' && tool.name === 'files' && tool.tools?.[0]?.name === 'read_note') ||
        (fn?.name === 'files__read_note' && disclosed('tool_namespace_flattened')),
      'Namespace changed without disclosure',
    );
  if (task === 'custom') {
    const schema = wire === 'converse'
      ? fn?.inputSchema?.json
      : fn?.parameters ?? fn?.input_schema ?? fn?.parametersJsonSchema;
    requireProof(
      (tool?.type === 'custom' && (tool.custom ?? tool).name === 'patch') ||
        (fn?.name === 'patch' &&
          schema?.properties?.input?.type === 'string' &&
          schema.required?.includes('input') &&
          disclosed('custom_tool_as_string_function')),
      'Custom tool changed without disclosure',
    );
  }
  if (task === 'cached' || task === 'search') {
    const hosted = tool?.googleSearch || tool?.type?.includes('web_search') || body.web_search_options;
    requireProof(hosted, 'Hosted search dropped');
    const cached = tool?.external_web_access === false;
    requireProof(
      task === 'cached' ? cached || disclosed('cached_search_as_live_search') : !cached,
      'Search access changed without disclosure',
    );
  }
}

export function checkPayload(body, task, member, client) {
  if (client) verifyInstructions(client, body);
  if (task === 'history' && Array.isArray(body.input))
    requireProof(
      !body.input.some((item) => /^msg_[a-f0-9]{32}$/.test(item.id)),
      'A router-generated item ID reached the next provider',
    );
  // Check every attempt, including a retryable failure and a missing reply.
  // A declaration without its selection could trigger a chargeable search.
  if (task === 'hosted-none' || task === 'cached-none') {
    const [tool] = body.tools ?? [];
    const messages = tool?.type === 'web_search_20250305' && tool.name === 'web_search';
    const hosted = messages || tool?.type === 'web_search' || (!tool && body.web_search_options != null);
    requireProof(hosted, 'Hosted search dropped or translated to an automatic-only tool');
    requireProof(
      messages ? body.tool_choice?.type === 'none' : body.tool_choice === 'none',
      'Hosted selection no longer prohibits execution',
    );
    requireProof((tool?.external_web_access === false) === (task === 'cached-none'), 'Hosted search mode changed');
  }
  if (['image', 'file', 'pdf', 'upload', 'audio', 'video'].includes(task)) {
    const media = member?.wire === 'chat-completions' && openAiCompatibleHost(member.provider)?.mediaInput;
    verifyAttachment(body, task, media?.[task]);
  }
  const json = JSON.stringify(body);
  if (task === 'history')
    requireProof(
      json.includes('seed-471') &&
        json.indexOf('seed-471') < json.indexOf('prior-472') &&
        json.indexOf('prior-472') < json.indexOf('Echo the proof'),
      'History order changed',
    );

  if (task === 'required' || task === 'named') {
    const choice = body.tool_choice ?? body.toolConfig?.functionCallingConfig ?? body.toolConfig?.toolChoice;
    const selected = choice?.function?.name ?? choice?.tool?.name ?? choice?.name ?? choice?.allowedFunctionNames?.[0];
    requireProof(
      task === 'required'
        ? choice === 'required' ||
            choice === 'REQUIRED' ||
            !!choice?.any ||
            choice?.type === 'any' ||
            choice?.mode === 'ANY'
        : selected === 'read_note' ||
            (['required', 'REQUIRED'].includes(choice) &&
              body.tools?.length === 1 &&
              body.tools[0].function?.name === 'read_note'),
      'Required or named tool choice changed',
    );
  }
  verifyDeclaration(body, task, client);
}

// Kimi Code can disable reasoning explicitly on the Messages API. A Chat
// provider with only positive effort levels may never receive that request.
export function verifyDisabled(t, body) {
  const efforts = t.efforts ?? t.row.clientProfiles[t.g.clientDialectId].reasoningEfforts ?? [];
  requireProof(efforts.includes('none'), 'Dispatched disabled thinking outside the admitted efforts');

  const controls = [
    ['thinking', body.thinking?.type === 'disabled'],
    ['reasoning', body.reasoning?.effort === 'none'],
    ['reasoning_effort', body.reasoning_effort === 'none'],
    ['enable_thinking', body.enable_thinking === false],
  ].filter(([key]) => key in body);
  requireProof(
    controls.length ? controls.every(([, disabled]) => disabled) : efforts.length === 1,
    'Disabled thinking changed',
  );
}

export function verifyState(task, native, group, e, slice) {
  if (task === 'compact' && !JSON.stringify(native).includes('opaque-compaction-fixture')) {
    requireProof(
      e.applied === 'best_effort' &&
        e.disclosures?.some(
          (code) =>
            code.includes('foreign_reasoning_state_dropped') &&
            slice.fidelityAdmission.degradationDecisions.some((d) => d.resultContract.reportCode === code),
        ),
      'Compaction state lost',
    );
  }
  if (task === 'reasoning') verifyMedium(native, group, e, slice);
}

export function verifySearchRequest(task, body, deployment) {
  requireProof(task !== 'search-none', 'Hosted search exclusion reached an incompatible provider');
  requireProof(JSON.stringify(body.messages ?? body.input ?? body.contents ?? '').includes('RFC 9110'), 'Search query changed');
  if (deployment) {
    const tool = body.tools?.[0];
    requireProof(tool?.googleSearch || tool?.type?.includes('web_search') || body.web_search_options,
      'Hosted search dropped');
    requireProof(tool?.external_web_access !== false && body.tool_choice !== 'none', 'Live search disabled');
    return;
  }
  requireProof(body.tools?.[0]?.type === 'deepseek_web_search', 'Lost search tool');
}

export function verifySearchResult(api, task, disclosures, reply, raw, deployment) {
  if (deployment) return checkHostedResult(api, task, reply, raw);
  requireProof(
    disclosures?.some((code) => code.endsWith('hosted_web_search_translated')),
    'No disclosure of translated search',
  );
  const msg = reply.choices?.[0].message ?? reply.output?.find((i) => i.type === 'message');
  const text = reply.content?.find((i) => i.type === 'text') ?? msg?.content?.[0];
  const call = raw.choices[0].message.server_tool_calls[0].calls[0];
  if (task === 'search-execution') {
    requireProof(
      call.status === 'completed' && call.action.queries[0] === 'RFC 9110',
      'Missing provider search evidence',
    );
    if (api === 'responses')
      requireProof(
        reply.output.some(
          (i) =>
            i.type === 'web_search_call' &&
            i.status === 'completed' &&
            i.action.query === call.action.queries[0] &&
            i.action.sources[0].url === call.sources[0].url,
        ),
        'Missing search item',
      );
    if (api === 'messages') {
      const [start, result, end] = reply.content;
      requireProof(
        start.type === 'server_tool_use' &&
          start.name === 'web_search' &&
          start.input.query === call.action.queries[0] &&
          result.type === 'web_search_tool_result' &&
          result.tool_use_id === start.id &&
          result.content[0].url === call.sources[0].url &&
          end.type === 'text',
        'Search result order or source lost',
      );
    }
  } else if (task === 'search-answer')
    requireProof((text?.text ?? msg.content) === 'HTTP Semantics', 'Wrong search answer');
  else {
    const annotation = (msg?.annotations ?? text?.annotations ?? text?.citations)?.[0];
    const citation = annotation?.url_citation ?? annotation;
    requireProof(
      citation?.url === 'https://example.org/rfc' &&
        citation.title === 'HTTP Semantics' &&
        (api === 'messages'
          ? citation.type === 'web_search_result_location'
          : (text?.text ?? msg.content).slice(citation.start_index, citation.end_index) === 'HTTP Semantics'),
      'Lost search citation',
    );
  }
  return 'pass';
}
