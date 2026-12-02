import assert from 'node:assert/strict';
import { test } from 'vitest';
import { playgroundModelHref, playgroundModelSelection, selectPlaygroundModel } from './models-playground.js';

test('model links encode exact public IDs and only support Playground API formats', () => {
  for (const [dialect, endpoint] of [
    ['openai.chat-completions', 'chat'], ['openai.responses', 'responses'], ['anthropic.messages', 'messages'],
  ]) {
    const href = playgroundModelHref('team/model + & alternate', dialect!);
    assert(href);
    assert.deepEqual(playgroundModelSelection(new URL(href, 'https://gateway.example').search), {
      model: 'team/model + & alternate', endpoint, provider: '',
    });
  }
  assert.equal(playgroundModelHref('example-model', 'example.chat'), null);
  assert.equal(playgroundModelHref(' ', 'openai.chat-completions'), null);
});


test('opening a model link changes only model, API format, and example-draft marker', () => {
  const saved = { 'test-model': 'old-model', 'test-endpoint': 'chat', 'test-prompt': 'Keep this prompt', 'test-stream': true, 'pg-auto-run': false };
  const selection = playgroundModelSelection('?model=team-chat&endpoint=messages');
  const selected = selectPlaygroundModel(saved, selection);
  assert.deepEqual(selected, { ...saved, 'test-model': 'team-chat', 'test-endpoint': 'messages', 'pg-provider': '', 'example-modified': true });
  assert.equal(saved['test-model'], 'old-model');
  assert.equal(selectPlaygroundModel(selected, selection), selected, 'revisiting an unchanged link does not replace the draft');
});

test('a model link can draft a request pinned to one provider, and ignores a value that is not a provider id', () => {
  const href = playgroundModelHref('team/model', 'openai.chat-completions', 'alpha-two');
  assert.equal(href, '/playground/?model=team%2Fmodel&endpoint=chat&provider=alpha-two');
  const selection = playgroundModelSelection(new URL(href!, 'https://gateway.example').search);
  assert.deepEqual(selection, { model: 'team/model', endpoint: 'chat', provider: 'alpha-two' });
  assert.equal(selectPlaygroundModel({ 'test-model': 'other' }, selection)['pg-provider'], 'alpha-two');
  assert.equal(playgroundModelSelection('?model=m&endpoint=chat&provider=Not%20An%20Id')?.provider, '');
  assert.equal(playgroundModelSelection('?model=m&endpoint=chat&provider=a&provider=b'), null);
});
