import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import {
  fidelityDecision,
  fidelityReport,
  providerEgressContext,
  type CanonicalResponseRequest,
  type FidelityIssue,
  type InputContentPart,
  type InputItem,
  type ProviderProfile,
} from '@tokedex/core/ir';
import { analyzeOpenAiChatRequest } from './provider/analyze-request.js';
import { encodeOpenAiChatRequest } from './provider/encode-request.js';
import { OPENAI_CHAT_PROFILE } from './provider/profile.js';
import type { OpenAiChatHostConventions } from './provider/host-conventions.js';

// Chat-wire upstreams take text tool messages and no text-file part, so the
// encoder reshapes both without losing content, and discloses each reshaping
// once per request.

const PDF = 'JVBERi0xLjQ=';
const PNG = 'iVBORw0KGgo=';
const context = (profile: ProviderProfile) => providerEgressContext(profile, 'https://provider.test/v1', undefined, fidelityDecision(profile, fidelityReport()), 1024);
const encode = (request: CanonicalResponseRequest, conventions?: OpenAiChatHostConventions) => (encodeOpenAiChatRequest(request, context(OPENAI_CHAT_PROFILE), conventions) as { messages: unknown[] }).messages;
const issues = (request: CanonicalResponseRequest, code: string): FidelityIssue[] => analyzeOpenAiChatRequest(request).issues.filter((issue) => issue.code === code);

const text = (value: string): InputContentPart => ({ type: 'input_text', text: value });
const image: InputContentPart = { type: 'input_image', source: { type: 'base64', mediaType: 'image/png', data: PNG } };
const chart: InputContentPart = { type: 'input_file', filename: 'chart.png', source: { type: 'base64', mediaType: 'image/png', data: PNG } };
const pdf: InputContentPart = { type: 'input_file', filename: 'report.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: PDF } };
const notes: InputContentPart = { type: 'input_file', filename: 'notes.md', source: { type: 'base64', mediaType: 'text/markdown', data: 'SGVsbG8=' } };
const user = (content: string | InputContentPart[]): InputItem => ({ type: 'message', role: 'user', content });
const call = (callId: string): InputItem => ({ type: 'function_call', assistantMessageId: 'am_1', callId, callIdSource: 'provider', name: 'run', arguments: '{}' });
const output = (callId: string, value: string | InputContentPart[], isError?: boolean): InputItem => ({ type: 'function_call_output', callId, output: value, ...(isError === undefined ? {} : { isError }) });
const request = (...input: InputItem[]): CanonicalResponseRequest => ({ model: 'm', input });
const imageUrl = { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } };

describe('OpenAI Chat text files', () => {
  it('sends a text file as its text inside a file tag, and discloses every one in one issue', () => {
    const unnamed: InputContentPart = { type: 'input_file', source: { type: 'base64', mediaType: 'text/plain; charset=utf-8', data: 'SGk=' } };
    const inlined = request(user([text('Summarise.'), notes, unnamed]));
    assert.deepEqual(encode(inlined), [{ role: 'user', content: [
      { type: 'text', text: 'Summarise.' },
      { type: 'text', text: '<file name="notes.md">\nHello\n</file>' },
      { type: 'text', text: '<file name="file">\nHi\n</file>' },
    ] }]);
    assert.deepEqual(issues(inlined, 'provider.openai.text_file_inlined'), [{
      code: 'provider.openai.text_file_inlined', path: '$.input[0].content[1]', feature: 'text file', fidelity: 'lossless_transform',
      reason: 'Chat Completions has no text-file part, so 2 text files are sent as text inside a <file> tag.',
    }]);
    assert.equal(analyzeOpenAiChatRequest(inlined).fidelity, 'lossless_transform');
  });

  it('refuses a text file that is not UTF-8, and any other non-PDF document', () => {
    for (const part of [
      { type: 'input_file', source: { type: 'base64', mediaType: 'text/plain', data: '//4=' } },
      { type: 'input_file', source: { type: 'base64', mediaType: 'text/plain; charset=utf-16', data: 'SGk=' } },
      { type: 'input_file', source: { type: 'base64', mediaType: 'application/octet-stream', data: PDF } },
      { type: 'input_file', source: { type: 'url', url: 'https://files.test/notes.txt', mediaType: 'text/plain' } },
    ] satisfies InputContentPart[]) {
      assert.equal(analyzeOpenAiChatRequest(request(user([part]))).fidelity, 'unsupported', JSON.stringify(part));
    }
  });
});

describe('OpenAI Chat tool-result attachments', () => {



  it('sends a result whose text follows an attachment whole, in order, and discloses it', () => {
    const interleaved = request(user('Fetch them.'), call('call_A'), output('call_A', [text('A'), pdf, text('C'), chart, text('E')]));
    const pdfPart = { type: 'file', file: { filename: 'report.pdf', file_data: `data:application/pdf;base64,${PDF}` } };
    assert.deepEqual(encode(interleaved).slice(2), [
      { role: 'tool', tool_call_id: 'call_A', content: '[tool returned 5 content part(s); see the following user message]' },
      { role: 'user', content: [
        { type: 'text', text: 'Content returned by tool call call_A, in order:' },
        { type: 'text', text: 'A' }, pdfPart, { type: 'text', text: 'C' }, imageUrl, { type: 'text', text: 'E' },
        { type: 'text', text: 'End of content returned by tool call call_A.' },
      ] },
    ]);
    const analysis = analyzeOpenAiChatRequest(interleaved, OPENAI_CHAT_PROFILE, 'strict');
    assert.equal(analysis.fidelity, 'lossless_transform');
    assert.deepEqual(issues(interleaved, 'provider.openai.tool_result_relocated'), [{
      code: 'provider.openai.tool_result_relocated', path: '$.input[2].output', feature: 'tool-result text', fidelity: 'lossless_transform',
      reason: "A tool message's text is read before the attachments that follow it, so one tool result with text after an attachment is sent whole, in order, in the user message after the tool messages.",
    }]);
    // The same parts with every text first keep the tool message's text, so the two stay distinct.
    const collapsed = request(user('Fetch them.'), call('call_A'), output('call_A', [text('A'), text('C'), text('E'), pdf, chart]));
    assert.deepEqual(encode(collapsed)[2], { role: 'tool', tool_call_id: 'call_A', content: 'ACE\n[tool returned 2 attachment(s); see the following user message]' });
    assert.deepEqual(issues(collapsed, 'provider.openai.tool_result_relocated'), []);
  });

  it('keeps each call of a run under its own label, a whole result beside a split one, and marks a whole failed result', () => {
    const run = request(user('Run both.'), call('call_A'), call('call_B'), output('call_A', [image, text('caption')], true), output('call_B', [text('ok'), image]), user('continue'));
    assert.deepEqual(encode(run).slice(2), [
      { role: 'tool', tool_call_id: 'call_A', content: 'Error: [tool returned 2 content part(s); see the following user message]' },
      { role: 'tool', tool_call_id: 'call_B', content: 'ok\n[tool returned 1 image(s); see the following user message]' },
      { role: 'user', content: [
        { type: 'text', text: 'Content returned by tool call call_A, in order:' }, imageUrl, { type: 'text', text: 'caption' },
        { type: 'text', text: 'End of content returned by tool call call_A.' },
        { type: 'text', text: 'Images returned by tool call call_B:' }, imageUrl,
        { type: 'text', text: 'continue' },
      ] },
    ]);
    // A user message joined after a whole result stays apart from the tool's last text.
    const last = request(user('Fetch.'), call('call_A'), output('call_A', [pdf, text('Page 2 notes:')]), user('What is the total?'));
    assert.deepEqual((encode(last).at(-1) as { content: unknown[] }).content.slice(-3), [
      { type: 'text', text: 'Page 2 notes:' },
      { type: 'text', text: 'End of content returned by tool call call_A.' },
      { type: 'text', text: 'What is the total?' },
    ]);
  });


  it('flattens a text-only tool output to its string', () => {
    const flattened = request(user('Run it.'), call('call_A'), output('call_A', [text('part1'), text('part2')]));
    assert.deepEqual(encode(flattened).at(-1), { role: 'tool', tool_call_id: 'call_A', content: 'part1part2' });
    assert.equal(analyzeOpenAiChatRequest(flattened).fidelity, 'native');
  });

  it('sends a failed tool result with "Error: " before it, and discloses the flag', () => {
    const failed = request(user('Run them.'), call('call_A'), call('call_B'), output('call_A', 'not found', true), output('call_B', [image], true));
    assert.deepEqual(encode(failed).slice(2, 4), [
      { role: 'tool', tool_call_id: 'call_A', content: 'Error: not found' },
      { role: 'tool', tool_call_id: 'call_B', content: 'Error: [tool returned 1 image(s); see the following user message]' },
    ]);
    assert.deepEqual(issues(failed, 'provider.openai.tool_error_flag_inlined'), [{
      code: 'provider.openai.tool_error_flag_inlined', path: '$.input[3].isError', feature: 'tool-result error flag', fidelity: 'lossless_transform',
      reason: 'Chat Completions tool messages have no error flag, so 2 failed tool results are sent with "Error: " before the result.',
    }]);
    assert.deepEqual(encode(request(user('Go.'), call('call_A'), output('call_A', '', true))).at(-1), { role: 'tool', tool_call_id: 'call_A', content: 'Error' });
    assert.equal(analyzeOpenAiChatRequest(failed, OPENAI_CHAT_PROFILE, 'strict').fidelity, 'lossless_transform');
  });

  it('relocates a custom tool\'s attachments where custom tools are string functions', () => {
    const custom = request(
      user('Draw it.'),
      { type: 'custom_tool_call', assistantMessageId: 'am_1', callId: 'call_C', callIdSource: 'provider', name: 'draw', input: 'a cat' },
      { type: 'custom_tool_call_output', callId: 'call_C', output: [image] },
    );
    assert.deepEqual(encode(custom, { customToolsAsStringFunctions: true }).slice(2), [
      { role: 'tool', tool_call_id: 'call_C', content: '[tool returned 1 image(s); see the following user message]' },
      { role: 'user', content: [{ type: 'text', text: 'Images returned by tool call call_C:' }, imageUrl] },
    ]);
  });

  it('refuses tool-result attachments to a host that takes no multimodal content, which still takes text files', () => {
    const textOnly: ProviderProfile = { ...OPENAI_CHAT_PROFILE, id: 'text-only-host', capabilities: { ...OPENAI_CHAT_PROFILE.capabilities, multimodal: 'unsupported' } };
    const analysis = analyzeOpenAiChatRequest(request(user('Go.'), call('call_A'), output('call_A', [image])), textOnly);
    assert.equal(analysis.fidelity, 'unsupported');
    assert.ok(analysis.issues.some((issue) => issue.feature === 'multimodal content'));
    assert.equal(analyzeOpenAiChatRequest(request(user('Go.'), call('call_A'), output('call_A', [text('ok')])), textOnly).fidelity, 'native');
    assert.equal(analyzeOpenAiChatRequest(request(user([notes]), call('call_A'), output('call_A', [notes])), textOnly).fidelity, 'lossless_transform');
  });

});
