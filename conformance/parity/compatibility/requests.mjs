// Public request shapes shared by the gateway and all three embedded drivers.
// The caller supplies a catalogue binding, never the result of admission.
import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';
import { search } from './recordings.mjs';

export const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
// A complete blank one-page PDF, so an exact byte comparison has a valid input.
function blankPage() {
  let data = '%PDF-1.4\n';
  const refs = ['0000000000 65535 f '];
  for (const dict of [
    '/Type /Catalog /Pages 2 0 R',
    '/Type /Pages /Kids [3 0 R] /Count 1',
    '/Type /Page /Parent 2 0 R /MediaBox [0 0 32 32] /Resources << >>',
  ]) {
    refs.push(String(data.length).padStart(10, '0') + ' 00000 n ');
    data += refs.length - 1 + ' 0 obj\n<< ' + dict + ' >>\nendobj\n';
  }
  data +=
    'xref\n0 4\n' + refs.join('\n') + '\ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + data.length + '\n%%EOF\n';
  return Buffer.from(data).toString('base64');
}
export const pdf = blankPage();
export const video = 'AAAAGGZ0eXBtcDQyAAAAAG1wNDJpc29t';
export const file = Buffer.from('agent file proof').toString('base64');
export const caps = {
  audio: 'input.audio',
  video: 'input.video',
  'serial-tools': 'tools.parallel-calls-disabled',
  'namespace-custom': 'tools.namespaced-custom-roundtrip',
  'code-interpreter': 'tools.code-interpreter',
  'image-generation': 'tools.image-generation',
  'tool-search': 'tools.tool-search',
  'hosted-choice': 'tools.hosted-tool-choice',
  required: 'tools.required-choice',
  named: 'tools.named-function-choice',
  'json-object': 'output.json-object',
  'json-schema': 'output.json-schema',
  'cache-breakpoint': 'conversation.explicit-cache-breakpoints',
  'redacted-history': 'reasoning.redacted-state',
  'signed-history': 'reasoning.signed-state',
  stream: 'streaming.lifecycle',
  tools: 'tools.function-roundtrip',
  custom: 'tools.custom-roundtrip',
  namespace: 'tools.namespace',
  reasoning: 'reasoning.control',
  history: 'conversation.history',
  image: 'input.image',
  pdf: 'input.file',
  file: 'input.file',
  search: 'tools.web-search',
  cached: 'tools.cached-web-search',
};
// Include translated routes. A constructed response can verify translation
// but cannot verify the result of an actual provider search.
function searchable(t) {
  const groups = t.router ? t.pool.map((p) => p.group) : [t.g ?? t.group];
  return groups.some((group) => group?.capabilities.includes(caps.search) ||
    group?.operations.some((operation) => operation.fidelityAdmission.degradationDecisions.some(
      (rule) => rule.clientDialectId === group.clientDialectId &&
        ['translate-hosted-web-search', 'translate-hosted-web-search-explicit'].includes(rule.degradationId),
    )));
}

export function tasks(t) {
  const cases = [
    'buffered',
    'late-error',
    'serial-tools',
    'video',
    ...(t.api === 'messages' ? [] : ['audio']),
    ...(t.api === 'messages' ? ['signed-history', 'redacted-history', 'json-schema'] : ['json-schema', 'json-object']),
    ...(t.api === 'responses'
      ? ['cache-breakpoint', 'namespace-custom', 'code-interpreter', 'image-generation', 'tool-search', 'hosted-choice']
      : []),
    'required',
    'named',
    'stream',
    'tools',
    'history',
    'reasoning',
    ...(t.api === 'messages' ? ['reasoning-disabled'] : []),
    'image',
    'pdf',
    'file',
    'upload',
    'search',
    'hosted-none',
    ...(!t.router ? ['billing'] : []),
    ...(t.hosted && t.api === 'responses' ? ['search-none'] : []),
    ...(searchable(t) ? ['search-execution', 'search-answer', 'search-citation'] : []),
    ...(t.api !== 'messages' ? ['custom'] : []),
    ...(t.api === 'responses' ? ['namespace', 'cached', 'cached-none', 'compact'] : []),
  ];
  if (!t.router) return cases;
  return [
    ...cases,
    'rank',
    'fallback',
    'exclude',
    'no-credentials',
    ...cases.filter((task) => !['reasoning-disabled', 'late-error'].includes(task)).map((task) => task + '-fallback'),
  ];
}
// An independent interpretation of the catalogue's filter and sort data, at the requested effort.
export function ranking(t, mode, effort = t.effort ?? 'medium', adaptive = true) {
  const pipeline = t.router.modelGroupStrategy.strategy.pipeline;
  const fields = {
    intelligence: (v) => v.intelligenceIndex?.value,
    'cost-per-task': (v) => v.costPerTask?.usd,
    'time-per-task': (v) => v.timePerTask?.seconds,
  };
  const [[metric, dir]] = Object.entries(pipeline.find((p) => p.sort).sort[0]);
  const score = (v) => Number(fields[metric](v));
  const direction = dir === 'asc' ? 1 : -1;
  const filtered = (v) => pipeline.some((stage) =>
    Object.entries(stage.filter ?? {}).some(([key, bounds]) => {
      const value = Number(fields[key](v));
      return !Number.isFinite(value) ||
        Object.entries(bounds).some(([op, x]) => (op === '>=' ? value < x : value > x));
    }),
  );
  const eligible = [],
    excluded = [];
  for (const { group, variants, members: pool, efforts } of t.pool) {
    const slices = Map.groupBy(pool, (d) => memberSlice(group, d.deployment ?? d));
    // Rank the model before checking readiness. A native Messages slice sets
    // the default for the whole Group, even with only a Chat key available.
    const native = t.api === 'messages' && group.operations.some((op) => op.providerDialectId === 'anthropic.messages');
    const admitted = new Set();
    let candidate;
    for (const [operation, members] of slices) {
      const { fidelityAdmission: admission, providerDialectId } = operation;
      const mayDefault =
        (mode === 'default' ? admission.defaultMode : mode) === 'best_effort' &&
        admission.degradationDecisions.some((d) => d.degradationId === 'drop-unbound-reasoning-effort');
      // Omission is its own request. Native Messages keeps the provider's
      // default high effort. Otherwise choose the best accepted measurement
      // for this strategy after its thresholds, even when it isn't medium.
      const off = variants.filter((v) => v.reasoning === false);
      let v;
      if (effort === 'omitted') {
        const labelled = variants.filter((x) => x.effort != null && x.reasoning !== false);
        const slots = labelled.length
          ? labelled.filter((x) => native ? x.effort === 'high' : efforts.includes(x.effort))
          : variants.filter((x) => x.reasoning !== false);
        v = slots.filter((x) => Number.isFinite(score(x)) && !filtered(x))
          .sort((a, b) => direction * (score(a) - score(b)))[0];
      } else if (effort === 'none') {
        if (off.length === 1 && efforts.includes('none')) v = off[0];
      } else {
        v = variants.find((x) => x.effort === effort && efforts.includes(effort));
        if (!v && mayDefault && !efforts.length && variants.length === 1 && variants[0].effort === null)
          v = variants[0];
      }
      const name = group.publicModelId;
      // Messages adaptive thinking must survive on the provider request.
      if (!v || !Number.isFinite(score(v))) {
        excluded.push(name + ' missing score');
        continue;
      }
      if (
        adaptive &&
        effort !== 'omitted' &&
        effort !== 'none' &&
        t.api === 'messages' &&
        mode === 'strict' &&
        providerDialectId !== 'anthropic.messages'
      ) {
        excluded.push(name + ' no native adaptive thinking');
        continue;
      }
      if (filtered(v)) {
        excluded.push(name + ' outside threshold');
        continue;
      }
      candidate = { name, score: score(v), effort: v.effort ?? 'provider default' };
      for (const member of members) admitted.add(member);
    }
    // A Group can interleave hosts on different APIs. Slice order is not retry order.
    if (candidate) eligible.push({ ...candidate, members: pool.filter((member) => admitted.has(member)) });
  }
  eligible.sort((a, b) => direction * (a.score - b.score));
  return { eligible, excluded };
}

function media(api, task) {
  if (task === 'audio') return { type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } };
  const data = { image, pdf, file, video }[task];
  const type = { image: 'image/png', pdf: 'application/pdf', file: 'text/plain', video: 'video/mp4' }[task];
  const url = 'data:' + type + ';base64,' + data;
  const filename = task === 'video' ? 'proof.mp4' : task === 'pdf' ? 'proof.pdf' : 'proof.txt';
  if (task === 'upload')
    return api === 'chat'
      ? { type: 'file', file: { file_id: 'file_proof' } }
      : api === 'messages'
        ? { type: 'document', source: { type: 'file', file_id: 'file_proof' } }
        : { type: 'input_file', file_id: 'file_proof' };
  if (api === 'messages')
    return {
      type: task === 'image' ? 'image' : 'document',
      ...(task === 'image' ? {} : { title: filename }),
      source: { type: 'base64', media_type: type, data },
    };
  if (api === 'responses')
    return task === 'image'
      ? { type: 'input_image', image_url: url }
      : { type: 'input_file', filename, file_data: url };
  return task === 'image'
    ? { type: 'image_url', image_url: { url } }
    : { type: 'file', file: { filename, file_data: url } };
}
const schema = {
  type: 'object',
  properties: { note: { type: 'string' } },
  required: ['note'],
  additionalProperties: false,
};
function declaration(api, task) {
  if (task === 'search' || task === 'cached')
    return api === 'messages'
      ? { type: 'web_search_20250305', name: 'web_search' }
      : { type: 'web_search', external_web_access: task === 'search' };
  if (task === 'custom')
    return api === 'chat' ? { type: 'custom', custom: { name: 'patch' } } : { type: 'custom', name: 'patch' };
  if (task === 'namespace')
    return { type: 'namespace', name: 'files', description: 'Files', tools: [declaration('responses', 'tools')] };
  if (api === 'messages') return { name: 'read_note', input_schema: schema };
  const fn = { name: 'read_note', parameters: schema };
  return api === 'chat' ? { type: 'function', function: fn } : { type: 'function', ...fn };
}
export function firstStep({ t, mode, task, form, effort }) {
  const body = payload(t, task, effort, mode);
  delete body.stream;
  body.model = t.address;
  return {
    operation: (t.api === 'chat' ? 'chat.completions' : t.api) + '.' + form,
    body,
    fidelity: mode,
    curlHeaders: { 'x-tokedex-fidelity-policy': mode },
  };
}

// Streaming Chat clients can echo the delta index on each function call.
// Keep buffered replies and custom tools in their original shape.
export function chatHistory(message, stream) {
  if (!stream) return message;
  return {
    ...message,
    tool_calls: message.tool_calls.map((call, index) => (call.type === 'function' ? { ...call, index } : call)),
  };
}

export function payload(t, task, effort = t.effort ?? 'medium', mode) {
  if (task.startsWith('search-')) {
    const body = { ...search[t.api].body, model: t.address };
    if (task === 'search-none') Object.assign(body, { tools: [{ type: 'web_search' }], tool_choice: 'none' });
    if (t.router) {
      // The embedded TypeScript SDK receives this object directly. Keep
      // absent controls absent, just as they are after JSON serialization.
      const controls = payload(t, 'search', effort);
      for (const key of ['reasoning', 'thinking', 'output_config', 'reasoning_effort'])
        if (controls[key] !== undefined) body[key] = controls[key];
    }
    return body;
  }
  const { api } = t;
  const text = { role: 'user', content: 'Echo the proof' };
  if (['audio', 'video', 'image', 'pdf', 'file', 'upload'].includes(task))
    text.content = [{ type: api === 'responses' ? 'input_text' : 'text', text: text.content }, media(api, task)];
  // The same instruction travels in a different place in Codex, Claude
  // Code and Chat clients. Keep the user and instruction roles distinct.
  const instruction = 'Work only in the current repository.';
  const messages = [text];
  if (task === 'history') {
    // A Responses client resuming after a model switch echoes the assistant
    // item minted by the router for the previous provider.
    const prior = api === 'responses'
      ? { type: 'message', role: 'assistant', id: 'msg_0123456789abcdef0123456789abcdef',
          content: [{ type: 'output_text', text: 'prior-472' }] }
      : { role: 'assistant', content: 'prior-472' };
    messages.unshift({ role: 'user', content: 'seed-471' }, prior);
  }
  const b = {
    stream: task !== 'buffered',
    ...(api === 'responses' ? { store: false, instructions: instruction, input: messages } : { messages }),
    ...(api === 'messages' ? { max_tokens: 4096, system: [{ type: 'text', text: instruction }] } : {}),
  };
  if (api === 'chat') messages.unshift({ role: 'system', content: instruction });
  if (api === 'responses' && task === 'tools')
    b.input.unshift({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Read before editing.' }] });
  if (task === 'signed-history' || task === 'redacted-history') {
    const thought =
      task === 'signed-history'
        ? { type: 'thinking', thinking: 'prior', signature: 'signed-471' }
        : { type: 'redacted_thinking', data: 'redacted-471' };
    b.messages.unshift(
      { role: 'user', content: 'seed-471' },
      { role: 'assistant', content: [thought, { type: 'text', text: 'prior-472' }] },
    );
  }
  if (task === 'code-interpreter') b.tools = [{ type: 'code_interpreter', container: { type: 'auto' } }];
  if (task === 'image-generation') b.tools = [{ type: 'image_generation' }];
  if (task === 'tool-search') b.tools = [{ type: 'tool_search' }];
  if (task === 'hosted-choice') {
    b.tools = [{ type: 'web_search' }];
    b.tool_choice = { type: 'web_search' };
  }
  if (task === 'namespace-custom')
    b.tools = [{ ...declaration(api, 'namespace'), tools: [declaration(api, 'custom')] }];
  if (task === 'cache-breakpoint') {
    b.input[0].type = 'message';
    b.input[0].content = [
      { type: 'input_text', text: 'Echo the proof', prompt_cache_breakpoint: { mode: 'explicit' } },
    ];
    b.prompt_cache_options = { mode: 'explicit', ttl: '30m' };
  }
  if (task === 'json-object' || task === 'json-schema') {
    const definition = { name: 'proof', schema, strict: true };
    const format =
      task === 'json-object'
        ? { type: 'json_object' }
        : { type: 'json_schema', ...(api === 'chat' ? { json_schema: definition } : definition) };
    if (api === 'messages') b.output_config = { format: { type: 'json_schema', schema } };
    else if (api === 'chat') b.response_format = format;
    else b.text = { format };
  }
  if (task === 'serial-tools') {
    b.tools = [declaration(api, 'tools')];
    if (api === 'messages') b.tool_choice = { type: 'auto', disable_parallel_tool_use: true };
    else b.parallel_tool_calls = false;
  }
  if (task === 'reasoning-disabled') b.thinking = { type: 'disabled' };
  if (task === 'compact') b.input.unshift({ type: 'compaction', encrypted_content: 'opaque-compaction-fixture' });
  if ((t.router && effort !== 'omitted' && task !== 'reasoning-disabled' && task !== 'no-credentials') || task === 'reasoning')
    Object.assign(
      b,
      api === 'chat'
        ? { reasoning_effort: effort }
        : api === 'responses'
          ? { reasoning: { effort } }
          : { thinking: { type: 'adaptive' }, output_config: { ...b.output_config, effort } },
    );
  if (task === 'hosted-none' || task === 'cached-none') {
    b.tool_choice = api === 'messages' ? { type: 'none' } : 'none';
    if (api === 'chat') b.web_search_options = {};
    else b.tools = [declaration(api, task === 'cached-none' ? 'cached' : 'search')];
  } else if (task === 'search' && api === 'chat') b.web_search_options = {};
  else if (['tools', 'custom', 'namespace', 'search', 'cached'].includes(task)) b.tools = [declaration(api, task)];
  // Claude Code mixes eager tools with tools loaded on demand. A
  // cross-dialect strict request cannot opt into eager loading instead.
  if (api === 'messages' && task === 'tools' && mode === 'best_effort') {
    const members = t.router ? t.pool.flatMap((g) => g.members) : [t.d ?? t.member];
    const toolLimit = d => (d?.deploymentId ? deploymentOperation(d) : d)?.maxToolDefinitions;
    if (members.every((d) => (toolLimit(d) ?? Infinity) >= 2))
      b.tools.push({ name: 'list_notes', input_schema: schema, defer_loading: true });
  }
  if (['required', 'named'].includes(task)) {
    b.tools = [declaration(api, 'tools')];
    b.tool_choice =
      api === 'messages'
        ? task === 'required'
          ? { type: 'any' }
          : { type: 'tool', name: 'read_note' }
        : task === 'required'
          ? 'required'
          : api === 'chat'
            ? { type: 'function', function: { name: 'read_note' } }
            : { type: 'function', name: 'read_note' };
  }
  return b;
}
