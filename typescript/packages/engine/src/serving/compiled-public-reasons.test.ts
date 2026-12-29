import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { FidelityError } from '@tokedex/core/ir';
import { assertResponsesInputReplay } from '@tokedex/codecs/responses';
import { analyzeGeminiRequest, GEMINI_PROFILE } from '@tokedex/codecs/google';
import { CompiledFidelityRefusal, CompiledGroupError } from '../groups/compiled-group-errors.js';
import { compiledGroupPublicMessage, compiledRequestRefusalMessage } from './compiled-public-reasons.js';

const ISSUE = { path: '$.reasoning.effort', feature: 'reasoning effort', fidelity: 'lossy_transform' } as const;

describe('compiled public refusal wording', () => {
  it('explains the stateless image-generation replay limit', () => {
    assert.throws(() => assertResponsesInputReplay([{ type: 'image_generation_call', action: 'generate' }]), (error: unknown) => {
      assert.ok(error instanceof FidelityError);
      assert.equal(compiledRequestRefusalMessage(error), 'request cannot be represented by this deployment without losing required state: $.input[0]; the router does not accept a replayed image_generation_call: the provider does not keep image_generation_call items when store is false, so they cannot be replayed; send the image back as an input_image instead, or drop the item');
      return true;
    });
  });


  it('names the generation controls a model refuses so the caller can drop them', () => {
    const refusal = (request: Parameters<typeof analyzeGeminiRequest>[0]) => compiledRequestRefusalMessage(
      new FidelityError(analyzeGeminiRequest(request, GEMINI_PROFILE, 'strict', { refusedControls: ['penalties', 'logprobs'] }).issues, 'request'));
    assert.equal(refusal({ model: 'fixture', input: 'hi', presencePenalty: 0.5, frequencyPenalty: 0.5 }),
      'request cannot be represented by this deployment without losing required state: $.presencePenalty, $.frequencyPenalty; this model does not accept presence or frequency penalties; remove them to have it answered');
    assert.equal(refusal({ model: 'fixture', input: 'hi', logprobs: { enabled: true } }),
      'request cannot be represented by this deployment without losing required state: $.logprobs; this model does not accept log probabilities; remove them to have it answered');
    assert.match(refusal({ model: 'fixture', input: 'hi', presencePenalty: 0.5, logprobs: { enabled: true, topLogprobs: 2 } }),
      /; this model does not accept presence or frequency penalties or log probabilities; remove them to have it answered$/u);
  });

  it('says how to get a provider file ID served when the route cannot bind it to one account', () => {
    const issue = { path: '$.input[0].content[0].source', feature: 'provider file reference', fidelity: 'unsupported' } as const;
    assert.equal(
      compiledRequestRefusalMessage(new CompiledFidelityRefusal([{ ...issue, code: 'router.file_reference.ambiguous_owner' }], 'file-reference-ambiguous-owner')),
      'request cannot be represented by this deployment without losing required state: $.input[0].content[0].source; an uploaded file ID names no account, and this model is served through more than one account that could hold it, so the router sends it to none; send the file inline or by URL, or address a model served through one account',
    );
    assert.match(compiledRequestRefusalMessage(new CompiledFidelityRefusal([{ ...issue, code: 'router.file_reference.incompatible_route' }], 'file-reference-incompatible-route')),
      /; an uploaded file ID can be read only by the provider that issued it, through the account that uploaded it,/u);
  });


  it('names the refused tool by position and type, or as a declared tool', () => {
    const named = new CompiledGroupError('x', { kind: 'UnsupportedRequest', publicReason: 'unadmitted-tool', publicTool: { index: 2, type: 'web_search' } });
    assert.equal(compiledGroupPublicMessage(named), 'tools[2] of type "web_search" is not supported by this model');
    const unnamed = new CompiledGroupError('x', { kind: 'UnsupportedRequest', publicReason: 'unadmitted-tool' });
    assert.equal(compiledGroupPublicMessage(unnamed), 'a declared tool is not supported by this model');
    assert.equal(compiledGroupPublicMessage(new CompiledGroupError('x', { kind: 'UnsupportedRequest' })), undefined);
  });


  it('words an effort refusal for a request that omitted the effort without telling it to omit one', () => {
    const omitted = (publicValues?: readonly string[]) => compiledGroupPublicMessage(new CompiledGroupError('x', {
      kind: 'UnsupportedRequest', publicReason: 'reasoning-effort-value-unadmitted', ...(publicValues === undefined ? {} : { publicValues }), publicFieldOmitted: true,
    }));
    assert.equal(omitted(['none', 'high']), 'this model serves this request only with a reasoning effort ($.reasoning.effort); send "none" or "high"');
    assert.equal(omitted(), 'this model serves no request with these reasoning settings ($.reasoning); change them');
  });


  it('joins a fidelity refusal and its reason with a semicolon', () => {
    assert.equal(
      compiledRequestRefusalMessage(new CompiledFidelityRefusal([ISSUE], 'reasoning-effort-requires-best-effort')),
      'request cannot be represented by this deployment without losing required state: $.reasoning.effort; reasoning effort ($.reasoning.effort) is served by this model only approximately, and reported; send x-tokedex-fidelity-policy: best_effort, or omit it',
    );
    assert.equal(
      compiledRequestRefusalMessage(new FidelityError([ISSUE], 'request')),
      'request cannot be represented by this deployment without losing required state: $.reasoning.effort',
    );
  });
});
