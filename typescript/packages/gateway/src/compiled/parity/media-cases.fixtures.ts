// Parity cases: the gateway reference driver
// evaluates these against the installed catalogue and writes each entry to
// conformance/parity/cases as language-neutral JSON.
/* eslint-disable @typescript-eslint/no-explicit-any -- cases are built and edited as plain JSON */
import { nativeFixture, nativeResources } from './upstream.fixtures.js';
import type { NativeData } from './authority.fixtures.js';

// Tiny invented binary inputs: these tests assert routing and wire carriage,
// never that a provider can extract useful content from the fixture bytes.
const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/6X8AAAAASUVORK5CYII=';
const pdf = Buffer.from('%PDF-1.4\nfixture\n%%EOF').toString('base64');
function mediaPart(dialect: string, kind: string): any {
  if (dialect === 'openai.responses') return ({
    image: { type: 'input_image', image_url: `data:image/png;base64,${image}`, detail: 'auto' },
    pdf: { type: 'input_file', file_data: `data:application/pdf;base64,${pdf}`, filename: 'fixture.pdf' },
    file: { type: 'input_file', file_id: 'file-fixture' },
    audio: { type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } },
    video: { type: 'input_video', video_url: 'https://media.example.test/fixture.mp4' },
  } as Record<string, any>)[kind];
  if (dialect === 'anthropic.messages') return ({
    image: { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } },
    pdf: { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } },
    file: { type: 'document', source: { type: 'file', file_id: 'file-fixture' } },
    audio: { type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } },
    video: { type: 'video', source: { type: 'url', url: 'https://media.example.test/fixture.mp4' } },
  } as Record<string, any>)[kind];
  return ({
    image: { type: 'image_url', image_url: { url: `data:image/png;base64,${image}`, detail: 'auto' } },
    pdf: { type: 'file', file: { file_data: `data:application/pdf;base64,${pdf}`, filename: 'fixture.pdf' } },
    file: { type: 'file', file: { file_id: 'file-fixture' } },
    audio: { type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } },
    video: { type: 'video_url', video_url: { url: 'https://media.example.test/fixture.mp4' } },
  } as Record<string, any>)[kind];
}

/** Native media grammar plus reviewed deployment and file-owner admission. */
export function nativeMediaCases({ authority, cells }: NativeData): any[] {
  const cases: any[] = [];
  const capabilities = (cell: any): string[] => authority.deploymentGroups.find((group: any) => group.groupId === `fixture-${cell.name}-${cell.clientDialect}`).capabilities;
  const provider = (cell: any): string => authority.deployments.find((deployment: any) => deployment.deploymentId === cell.deploymentId).providerId;
  for (const cell of cells.filter((cell: any) => cell.name !== 'fallback')) for (const kind of ['image', 'pdf', 'file', 'audio', 'video']) {
    const part = mediaPart(cell.clientDialect, kind);
    const input = cell.clientDialect === 'openai.responses'
      ? { model: cell.model, input: [{ role: 'user', content: [part] }], store: false, max_output_tokens: 64 }
      : { model: cell.model, messages: [{ role: 'user', content: [part] }], ...(cell.clientDialect === 'anthropic.messages' ? { max_tokens: 64 } : { max_completion_tokens: 64 }) };
    // Messages has no audio part; an OpenAI file ID reaches only OpenAI.
    const accepted = kind === 'image' || kind === 'pdf'
      || (kind === 'audio' && capabilities(cell).includes('input.audio') && cell.clientDialect !== 'anthropic.messages')
      || (kind === 'file' && (cell.name === 'messages'
        ? cell.clientDialect !== 'openai.chat-completions'
        : provider(cell) === 'openai' && cell.clientDialect !== 'anthropic.messages'));
    cases.push({ name: `${cell.clientDialect} ${kind} over ${cell.dialect}`, operation: `native.${nativeResources[cell.clientDialect]}.create`, input, cell, accepted,
      fixtures: accepted ? [nativeFixture(cell, false)] : [] });
  }
  const messages = cells.find((cell: any) => cell.name === 'messages' && cell.clientDialect === 'openai.chat-completions');
  for (const [name, data, accepted] of <any[]>[
    // UTF-8 BOM + “récolte”, with whitespace, omitted padding and nonzero discarded bits.
    ['Chat named UTF-8 attachment over Messages', '77u/ csOpY29sdGV', true],
    ['Chat text attachment with surplus padding over Messages', 'TWFu=', false],
  ]) cases.push({ name, operation: 'native.chat.completions.create', cell: messages, accepted,
    input: { model: messages.model, messages: [{ role: 'user', content: [{ type: 'file', file: {
      filename: 'harvest.txt', file_data: `data:text/plain;base64,${data}`,
    } }] }], max_completion_tokens: 64 }, fixtures: accepted ? [nativeFixture(messages, false)] : [],
  });
  for (const [mime, accepted] of <any[]>[
    ['application/x-ndjson', true], ['text/', false], ['application/++json', false],
    ['application/föö+json', false],
  ]) cases.push({ name: `Chat text-file MIME ${mime} over Messages`, operation: 'native.chat.completions.create', cell: messages, accepted,
    input: { model: messages.model, messages: [{ role: 'user', content: [{ type: 'file', file: {
      filename: 'input', file_data: `data:${mime};base64,e30=`,
    } }] }], max_completion_tokens: 64 }, fixtures: accepted ? [nativeFixture(messages, false)] : [],
  });
  const google = cells.find((cell: any) => cell.name === 'google' && cell.clientDialect === 'openai.responses');
  for (const media_type of ['audio/wav', 'video/mp4']) cases.push({
    name: `Responses ${media_type} file over Google`, operation: 'native.responses.create', cell: google, accepted: true,
    input: { model: google.model, input: [{ role: 'user', content: [{ type: 'input_file', file_data: 'AA==', media_type }] }], store: false },
    fixtures: [nativeFixture(google, false)],
  });
  return cases;
}

/** The same admission precedes native counting and explicitly disclosed estimates. */
export function nativeCountCases({ cells }: NativeData): any[] {
  const cases: any[] = [];
  for (const cell of cells.filter((cell: any) => cell.name !== 'fallback' && cell.clientDialect === 'anthropic.messages')) {
    const native = cell.name === 'messages' || cell.name === 'google';
    // Send the actual JSON bytes so each port sees the native number spelling.
    const fixture = { text: cell.name === 'messages' ? '{"input_tokens":17.0}' : '{"totalTokens":1.7e1}', headers: { 'content-type': 'application/json' } };
    cases.push({ name: `Messages token count over ${cell.dialect}`, operation: 'native.messages.count_tokens', cell, accepted: true, calls: native ? 1 : 0,
      input: { model: cell.model, messages: [{ role: 'user', content: 'Count fixture text.' }] }, fixtures: native ? [fixture] : [] });
    if (native) cases.push({ name: `Messages token count estimate after unavailable ${cell.dialect}`, operation: 'native.messages.count_tokens', cell, accepted: true, calls: 1,
      input: { model: cell.model, messages: [{ role: 'user', content: 'Count fixture text.' }] }, fixtures: [{ status: 503, json: { error: { message: 'fixture unavailable' } } }] });
  }
  return cases;
}


/** Native counters can be unavailable for a whole conversation containing tool or cached history. */
export function nativeHistoryCountCases({ cells }: NativeData): any[] {
  return cells.filter((cell: any) => cell.clientDialect === 'anthropic.messages' && cell.name !== 'fallback').map((cell: any) => {
    const native = cell.name === 'messages' || cell.name === 'google';
    const tool = { name: 'lookup', input_schema: { type: 'object', properties: { promptCacheBreakpoint: { type: 'string' } } } };
    const input = { model: cell.model, system: [{ type: 'text', text: 'Be brief.' },
      { type: 'text', text: 'Use tools.', cache_control: { type: 'ephemeral' } }], tools: [tool], messages: [
      { role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Ready' }, { role: 'user', content: 'Look it up' },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking' }, { type: 'tool_use', id: 'call_one', name: 'lookup', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_one', content: 'Found' }] },
    ] };
    return { name: 'Messages estimates admitted history on ' + cell.dialect, operation: 'native.messages.count_tokens', cell, input,
      accepted: true, calls: Number(native), fixtures: native ? [{ status: 503, json: { error: { message: 'unavailable' } } }] : [] };
  });
}

/** Connector scope preserves same-native buffered/count controls and rejects unsupported replay. */
export function nativeSecretCases({ cells }: NativeData): any[] {
  const cell = cells.find((cell: any) => cell.name === 'messages' && cell.clientDialect === 'anthropic.messages');
  const body = { model: cell.model, messages: [{ role: 'user', content: 'Reply ready.' }], max_tokens: 64,
    mcp_servers: [{ type: 'url', name: 'fixture', url: 'https://mcp.example.test', authorization_token: 'obvious-mcp-fixture-token', tool_configuration: { allowed_tools: ['lookup'] } }],
  };
  const { max_tokens: _maximum, ...countBody } = body;
  const responseCell = cells.find((entry: any) => entry.name === 'responses' && entry.clientDialect === 'openai.responses');
  return [
    { name: 'Messages scoped MCP authorization buffered', operation: 'native.messages.create', cell, input: body, accepted: true, fixtures: [nativeFixture(cell, false)] },
    { name: 'Messages nullable MCP tool configuration is omitted upstream', operation: 'native.messages.create', cell,
      input: { ...body, mcp_servers: [{ ...body.mcp_servers[0], tool_configuration: null }] }, accepted: true, fixtures: [nativeFixture(cell, false)] },
    { name: 'Messages scoped MCP authorization token count', operation: 'native.messages.count_tokens', cell, input: countBody, accepted: true, fixtures: [{ json: { input_tokens: 17 } }] },
    { name: 'Messages MCP streaming refuses before dispatch', operation: 'native.messages.stream', cell, input: body, accepted: false, fixtures: [] },
    { name: 'Messages upstream errors redact scoped MCP credentials', operation: 'native.messages.create', cell, input: body, accepted: false, calls: 1,
      sensitiveValues: ['obvious-mcp-fixture-token'], fixtures: [{ status: 400, json: { type: 'error', error: { type: 'invalid_request_error', message: 'echo obvious-mcp-fixture-token' } } }] },
    ...['tools', 'config'].map((form: any) => ({ name: `Responses configured MCP ${form} respects capability admission`, operation: 'native.responses.create', cell: responseCell, accepted: false, fixtures: [],
      sensitiveValues: ['obvious-mcp-fixture-token'], input: { model: responseCell.model, input: 'Hello', store: false,
        tools: [{ type: 'namespace', ...(form === 'tools' ? { name: 'fixture' } : {}), [form]: form === 'tools'
          ? [{ type: 'mcp', server_label: 'fixture', server_url: 'https://mcp.example.test', authorization: 'obvious-mcp-fixture-token' }]
          : { name: 'fixture', tools: [{ type: 'mcp', server_label: 'fixture', server_url: 'https://mcp.example.test', authorization: 'obvious-mcp-fixture-token' }] } }],
      },
    })),
    ...[null, 7, { type: 'sensitive_reference', handle: 'forged', persistence: 'transient' }].map((authorization_token, index) => ({
      name: `Messages invalid MCP credential ${index}`, operation: 'native.messages.create', cell, input: { ...body, mcp_servers: [{ ...body.mcp_servers[0], authorization_token }] }, accepted: false, fixtures: [],
    })),
  ];
}
