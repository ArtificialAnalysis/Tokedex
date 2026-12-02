import assert from 'node:assert/strict';
import { qualificationAuthority } from './authority.mjs';
import { nativeFixture, responseText } from './fixtures.mjs';
import { normalizeNative } from './native-compare.mjs';
import { assertParsedAnswer, compareExecution, generatedClockFields, normalizeGenerated } from './compare.mjs';

const tool = { type: 'function', name: 'lookup', description: 'Look up one fixture key.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false } };
const args = '{"key":"λ"}';
const familyFor = (cell) => cell.continuationDomainId?.replace(/\.conversation$/u, '') ?? cell.dialect;
const customInput = '*** Begin Patch\nedit λ\n*** End Patch';
const customTool = { type: 'custom', name: 'apply_patch', description: 'Edit the fixture.' };
const grammarTool = { ...customTool, format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' } };

/** Declare the complete scenario denominator before any consumer executes. */
export function advancedCaseIds(cells, languages) {
  const names = ['tool-output-and-signed-reasoning', 'stored-continuation', 'stored-by-default', 'stored-opt-out', 'tool-result-continuation', 'transcript-replay', 'structured-output', 'tool-run', 'malformed-stream', 'cancel-before-dispatch'];
  return [...new Set(cells.map(familyFor))].flatMap((family) => {
    const familyNames = [...names,
      ...(cells.some((cell) => familyFor(cell) === family && cell.dialect === 'openai.responses') ? ['tool-stream-carrier-name'] : []),
      ...(family === 'xai.responses' ? ['custom-tool-buffered', 'custom-tool-streamed', 'custom-tool-grammar-refusal', 'unrequested-encrypted-state', 'stored-unrequested-encrypted-state'] : []),
      ...(cells.some((cell) => familyFor(cell) === family && cell.dialect === 'google.generate-content') ? ['missing-signed-call'] : []),
    ];
    return familyNames.flatMap((name) => languages.map((language) => `${language}/${family}/${name}`));
  });
}
function customFixture(cell, streamed) {
  const fixture = nativeFixture(cell, false);
  const item = { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: customTool.name, arguments: JSON.stringify({ input: customInput }), status: 'completed' };
  const response = { ...fixture.json, output: [item] };
  if (!streamed) return { json: response };
  return functionStreamFixture(response, item);
}
function functionStreamFixture(response, item, reasoning) {
  response = { ...response, output: reasoning ? [reasoning, item] : [item] };
  const output_index = reasoning ? 1 : 0;
  const packets = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    ...(reasoning ? [
      { type: 'response.output_item.added', output_index: 0, item: { ...reasoning, summary: [] } },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
    ] : []),
    { type: 'response.output_item.added', output_index, item: { ...item, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', output_index, item_id: item.id, delta: item.arguments },
    { type: 'response.function_call_arguments.done', output_index, item_id: item.id, arguments: item.arguments },
    { type: 'response.output_item.done', output_index, item },
    { type: 'response.completed', response },
  ];
  return { text: packets.map((packet, sequence_number) => `data: ${JSON.stringify({ ...packet, sequence_number })}\n\n`).join('') };
}
function toolFixture(cell) {
  const fixture = nativeFixture(cell, false);
  const response = fixture.json;
  switch (cell.dialect) {
    case 'openai.chat-completions': response.choices[0].message = { role: 'assistant', content: null, tool_calls: [{ id: 'call_fixture', type: 'function', function: { name: 'lookup', arguments: args } }] }; response.choices[0].finish_reason = 'tool_calls'; break;
    case 'openai.responses': response.output = [
      ...(familyFor(cell) === 'xai.responses' ? [{ type: 'reasoning', id: 'native-reasoning-fixture', encrypted_content: 'fixture-encrypted-xai', summary: [{ type: 'summary_text', text: 'Need a lookup.' }] }] : []),
      { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: 'lookup', arguments: args, status: 'completed' },
    ]; break;
    case 'anthropic.messages': response.content = [{ type: 'thinking', thinking: 'Need a lookup.', signature: 'fixture-signed-thinking' }, { type: 'tool_use', id: 'call_fixture', name: 'lookup', input: JSON.parse(args) }]; response.stop_reason = 'tool_use'; break;
    case 'google.generate-content': response.candidates[0].content.parts = [{ functionCall: { id: 'call_fixture', name: 'lookup', args: JSON.parse(args) }, thoughtSignature: 'c2lnbmVk' }]; break;
    default: throw new Error(`no tool fixture for ${cell.dialect}`);
  }
  return fixture;
}
export function xaiToolFixture(cell, streaming) {
  const fixture = toolFixture(cell);
  if (!streaming) return fixture;
  const [reasoning, call] = fixture.json.output;
  return functionStreamFixture(fixture.json, call, reasoning);
}
function call(response) { return response.output.find((item) => item.type === 'function_call'); }
export async function runAdvanced({ authority, cells, credentials, languages, consume, storage }) {
  const results = [];
  const unsupportedScenarios = [];
  const executionLanguages = languages.includes('typescript') ? ['typescript', ...languages.filter((language) => language !== 'typescript')] : [...languages];
  storage ??= await qualificationAuthority({allResponsesControls:true});
  const toolsAvailable = (cell) => cell.behaviorBindings.some((binding) => /function-roundtrip/u.test(binding.behaviorContractId));
  const historyAvailable = (cell) => cell.behaviorBindings.some((binding) => binding.behaviorContractId.endsWith('.history.v1'));
  for (const family of new Set(cells.map(familyFor))) {
    const members = cells.filter((cell) => familyFor(cell) === family);
    const cell = members.find((cell) => toolsAvailable(cell) && historyAvailable(cell)) ?? members.find(toolsAvailable) ?? members[0];
    const records = new Map();
    const cases = [
      ['tool-output-and-signed-reasoning', { operation: 'responses.create', input: { input: 'Look up λ.', tools: [tool], store: false }, fixtures: [toolFixture(cell)] }, (out) => { const toolCall = call(out.result); assert.ok(toolCall); assert.equal(toolCall.name, 'lookup'); assert.deepEqual(JSON.parse(toolCall.arguments), JSON.parse(args)); if (cell.dialect === 'anthropic.messages') { assert.equal(out.result.output[0].type, 'reasoning'); assert.equal(out.result.output[0].providerState[0].signature, 'fixture-signed-thinking'); } if (cell.dialect === 'google.generate-content') assert.equal(toolCall.providerState[0].signature, 'c2lnbmVk'); }],
      ['stored-continuation', { calls: [ { operation: 'responses.create', input: { input: 'Look up λ.', tools: [tool], store: true } }, { operation: 'responses.create', input: { previousResponseId: '$previous', input: [{ type: 'function_call_output', callId: '$callId', output: 'fixture answer' }], tools: [tool], store: false } } ], fixtures: [toolFixture(cell), nativeFixture(cell, false, 'fixture answer')] }, (out) => { assert.equal(out.requests.length, 2); assert.equal(responseText(out.result[1]), 'fixture answer'); assert.ok(JSON.stringify(out.requests[1].body).includes('fixture answer')); }],
      ['stored-by-default', { calls: [ { operation: 'responses.create', input: { input: 'Look up λ.', tools: [tool] } }, { operation: 'responses.create', input: { previousResponseId: '$previous', input: [{ type: 'function_call_output', callId: '$callId', output: 'fixture answer' }], tools: [tool], store: false } } ], fixtures: [toolFixture(cell), nativeFixture(cell, false, 'fixture answer')] }, (out) => { assert.equal(out.requests.length, 2); assert.equal(responseText(out.result[1]), 'fixture answer'); }],
      ['stored-opt-out', { calls: [ { operation: 'responses.create', input: { input: 'Look up λ.', tools: [tool], store: false } }, { operation: 'responses.create', input: { previousResponseId: '$previous', input: [{ type: 'function_call_output', callId: '$callId', output: 'fixture answer' }], tools: [tool], store: false } } ], fixtures: [toolFixture(cell)] }, (out) => { assert.equal(out.ok, false); assert.equal(out.error.kind, 'PreviousResponseNotFound'); assert.equal(out.requests.length, 1, 'an unstored turn cannot be resumed'); }],
      ['tool-result-continuation', { calls: [ { operation: 'responses.create', input: { input: 'Look up λ.', tools: [tool], store: false } }, { operation: 'responses.create', input: { input: [...(cell.dialect === 'google.generate-content' ? ['$unsignedCall'] : []), { type: 'function_call_output', callId: '$callId', output: 'fixture answer' }], tools: [tool], store: false } } ], fixtures: [toolFixture(cell), nativeFixture(cell, false, 'fixture answer')] }, (out) => { assert.equal(out.requests.length, 2); assert.equal(responseText(out.result[1]), 'fixture answer'); }],
      ['transcript-replay', { calls: [ { operation: 'responses.create', input: { input: 'Look up λ.', tools: [tool], store: false } }, { operation: 'responses.create', input: { input: [{ type: 'message', role: 'user', content: 'Look up λ.' }, '$transcript', { type: 'function_call_output', callId: '$callId', output: 'fixture answer' }], tools: [tool], store: false } } ], fixtures: [toolFixture(cell), nativeFixture(cell, false, 'fixture answer')] }, (out) => { assert.equal(out.requests.length, 2); assert.equal(responseText(out.result[1]), 'fixture answer'); assert.ok(JSON.stringify(out.requests[1].body).includes('lookup')); }],
      ['structured-output', {operation:'native.responses.parse', input:{input:'Return JSON with ready true.',store:false},fixtures:[nativeFixture(cell,false,'{"ready":true}')]}, (out)=>{assertParsedAnswer(out.result);assert.equal(out.requests.length,1);}],
      ['tool-run', {operation:'tools.run', input:{prompt:'Look up λ.'},fixtures:[toolFixture(cell),nativeFixture(cell,false,'fixture answer')]}, (out)=>{assert.equal(out.requests.length,2);assert.ok(JSON.stringify(out.result).includes('fixture answer'));}],
      ['malformed-stream', { operation: 'responses.stream', input: { input: 'hello', store: false }, fixtures: [{ text: 'data: {"malformed":\n\n' }] }, (out) => { assert.equal(out.ok, false); assert.equal(out.requests.length, 1); }],
      ['cancel-before-dispatch', { operation: 'responses.create', cancel: true, input: { input: 'hello', store: false }, fixtures: [] }, (out) => { assert.equal(out.ok, false); assert.equal(out.requests.length, 0); }],
      ...(cell.dialect === 'openai.responses' ? [['tool-stream-carrier-name', { operation: 'responses.stream', input: { input: 'Look up λ.', tools: [tool], store: false }, fixtures: [functionStreamFixture(nativeFixture(cell, false).json, { type: 'function_call', id: 'fc_fixture', call_id: 'call_fixture', name: tool.name, arguments: args, status: 'completed' })] }, (out) => {
        const done = out.result.find((event) => event.type === 'response.function_call_arguments.done');
        assert.equal(done?.name, tool.name, 'canonical arguments completion retains the name from its item carrier');
        assert.equal(done.value, args);
        const terminal = out.result.find((event) => event.type === 'response.completed').response;
        assert.equal(call(terminal).name, tool.name);
        assert.equal(call(terminal).arguments, args);
      }]] : []),
      ...(familyFor(cell) === 'xai.responses' ? [false, true].map((streamed) => [`custom-tool-${streamed ? 'streamed' : 'buffered'}`, { operation: streamed ? 'responses.stream' : 'responses.create', input: { input: 'Edit the fixture.', tools: [customTool], toolChoice: { type: 'custom', name: customTool.name }, store: false }, fixtures: [customFixture(cell, streamed)] }, (out) => {
        const response = streamed ? out.result.find((event) => event.type === 'response.completed').response : out.result;
        assert.equal(response.output[0].type, 'custom_tool_call');
        assert.equal(response.output[0].input, customInput);
        if (streamed) assert.ok(out.result.every((event) => !event.type.includes('function_call_arguments')));
      }]) : []),
      ...(familyFor(cell) === 'xai.responses' ? [['custom-tool-grammar-refusal', { operation: 'responses.create', input: { input: 'Edit the fixture.', tools: [grammarTool], toolChoice: { type: 'custom', name: customTool.name }, store: false }, fixtures: [customFixture(cell, false)] }, (out) => {
        assert.equal(out.ok, false);
        assert.equal(out.requests.length, 0, 'unenforced grammar must refuse before dispatch');
        assert.equal(out.error.kind, 'FidelityError');
        assert.equal(out.error.phase, 'request');
        assert.ok(Array.isArray(out.error.issues), 'typed fidelity findings survive consumer serialization');
        assert.ok(out.error.issues.some((issue) => issue.path === '$.tools[0].format' && issue.fidelity === 'unsupported'));
      }]] : []),
      ...(cell.dialect === 'google.generate-content' ? [['missing-signed-call', { calls: [{operation:'responses.create',input:{input:'Look up λ.',tools:[tool],store:false}},{operation:'responses.create',input:{input:[{type:'function_call_output',callId:'$callId',output:'fixture answer'}],tools:[tool],store:false}}],fixtures:[toolFixture(cell)] }, (out)=>{assert.equal(out.ok,false);assert.equal(out.requests.length,1,'omitted signed call must refuse before another dispatch');}]] : []),
      ...(familyFor(cell) === 'xai.responses' ? [['unrequested-encrypted-state', { operation:'responses.create', input:{ input:'Look up λ.',tools:[tool],store:false }, fixtures:[toolFixture(cell)] }, (out)=>{assert.equal(out.result.output[0].type,'reasoning');assert.equal(out.result.output[0].providerState,undefined,'unrequested encrypted reasoning must stay out of the public response');}]] : []),
      ...(familyFor(cell) === 'xai.responses' ? [['stored-unrequested-encrypted-state', { calls:[{operation:'responses.create',input:{input:'Look up λ.',tools:[tool],store:true}},{operation:'responses.create',input:{previousResponseId:'$previous',input:[{type:'function_call_output',callId:'$callId',output:'fixture answer'}],tools:[tool],store:false}}],fixtures:[toolFixture(cell),nativeFixture(cell,false,'fixture answer')] }, (out)=>{assert.equal(out.requests.length,2);assert.equal(out.result[0].output[0].providerState,undefined);assert.ok(!JSON.stringify(out.requests[1].body).includes('fixture-encrypted-xai'),'unrequested state cannot enter stored replay');}]] : []),
    ];
    for (const [name, scenario, verify] of cases) {
      const stored = name === 'stored-continuation' || name === 'stored-by-default' || name === 'stored-opt-out' || name === 'stored-unrequested-encrypted-state';
      const requiresTools = scenario.operation?.startsWith('tools.') || scenario.input?.tools !== undefined || scenario.calls?.some((step) => step.input.tools !== undefined);
      const selected = name === 'structured-output' && cell.dialect === 'openai.chat-completions'
          ? members.find((candidate) => candidate.behaviorBindings.some((binding) => authority.behaviorContractDefinitions.some((definition) => definition.behaviorContractId === binding.behaviorContractId && definition.capabilityId === 'output.json-schema') && binding.parameterBindings.some((parameter) => authority.parameterDomainDefinitions.some((domain) => domain.parameterDomainId === parameter.parameterDomainId && domain.parameterId === 'control.honoring' && domain.domain.values?.includes('EXACT')))))
          : cell;
      const missingContract = requiresTools && !toolsAvailable(cell) ? 'function-roundtrip' : stored && !historyAvailable(cell) ? 'history' : selected === undefined ? 'exact-json-schema' : undefined;
      if (missingContract !== undefined) {
        for (const language of executionLanguages) unsupportedScenarios.push({ id: `${language}/${family}/${name}`, language, family, scenario: name, disposition: 'not-supported-by-installed-authority', missingContract });
        continue;
      }
      const responsesControl = stored || name === 'structured-output';
      const control = responsesControl ? storage.cells.find((candidate) => candidate.deploymentId === selected.deploymentId) : undefined;
      const unservedParse = name === 'structured-output' && control.referenceUnavailable === 'unapproved-responses-projection';
      for (const language of executionLanguages) {
        const model = control?.responsesAlias ?? selected.referenceAlias ?? selected.alias;
        const command = { ...scenario, authority: responsesControl ? storage.authority : authority, credentials };
        if (name === 'structured-output') command.fixtures = [nativeFixture(selected, false, '{"ready":true}')];
        const include = familyFor(cell) === 'xai.responses' && !name.includes('unrequested-encrypted-state') ? { include: ['reasoning.encrypted_content'] } : {};
        if (command.calls) command.calls = command.calls.map((step) => ({ ...step, input: { model, ...include, ...step.input } }));
        else command.input = { model, ...(command.operation.startsWith('responses.') ? include : {}), ...command.input };
        const id = `${language}/${familyFor(cell)}/${name}`;
        try {
          const output = await consume(language, command);
          if (unservedParse) {
            assert.equal(output.ok, false, 'parse requires an installed Responses projection');
            assert.equal(output.error.kind, 'NotFound');
            assert.equal(output.requests.length, 0, 'a Messages-only model cannot silently switch dialect');
          } else {
            if (!['stored-opt-out', 'malformed-stream', 'cancel-before-dispatch', 'missing-signed-call', 'custom-tool-grammar-refusal'].includes(name)) assert.equal(output.ok, true, JSON.stringify(output.error));
            verify(output);
          }
          if (name === 'tool-output-and-signed-reasoning' && familyFor(cell) === 'xai.responses') {
            assert.equal(output.result.output[0].type, 'reasoning');
            assert.equal(output.result.output[0].providerState[0].type, 'xai.reasoning');
            assert.equal(output.result.output[0].providerState[0].encryptedContent, 'fixture-encrypted-xai');
          }
          const record = { id, passed: true, requests: output.requests, result: output.result, error: output.error, generatedClockFields: generatedClockFields(selected.dialect, command.fixtures) };
          if (language === 'typescript') records.set(name, record);
          else if (records.has(name) && output.ok) {
            const reference = records.get(name);
            // Stored response handles are generated identifiers. Their use on
            // subsequent upstream calls remains subject to semantic replay tests.
            assert.equal(output.requests.length, reference.requests.length);
            for (let index = 0; index < output.requests.length; index++) {
              assert.equal(output.requests[index].method, reference.requests[index].method);
              assert.deepEqual(normalizeGenerated(output.requests[index].body), normalizeGenerated(reference.requests[index].body), `${name} request ${index} preserves controls and replay state`);
              assert.equal(output.requests[index].url, reference.requests[index].url);
            }
            if (name === 'structured-output') {
              assert.deepEqual(normalizeNative(output.result, selected.dialect, command.fixtures), normalizeNative(reference.result, selected.dialect, command.fixtures), 'the complete native parsed response preserves fields and provider identity');
            } else if (!command.calls) compareExecution({ ...reference, request: reference.requests[0] }, { request: output.requests[0], result: output.result }, name);
            else assert.deepEqual(normalizeGenerated(output.result, reference.generatedClockFields), normalizeGenerated(reference.result, reference.generatedClockFields));
          }
          results.push(record);
        } catch (error) { results.push({ id, passed: false, error: error.message }); }
      }
    }
  }
  return { results, unsupportedScenarios };
}
