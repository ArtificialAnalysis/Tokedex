/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CatalogueModelView } from '../../../src/user-management/shared-dto.js';
import { soloVocabularyViolations } from '../../../src/user-management/shared.js';
import { ModelScopePicker } from './model-scope-picker.js';

const MODELS: readonly CatalogueModelView[] = [
  { id: 'fixture/reviewed', clientDialects: ['chatCompletions'], kind: 'group' },
  { id: 'fixture/custom', clientDialects: ['chatCompletions'], kind: 'custom' },
];

function render(value: readonly string[] | null, ceiling: readonly string[] | null = null): string {
  return renderToStaticMarkup(<ModelScopePicker models={MODELS} value={value} ceiling={ceiling} onChange={() => undefined} />);
}

test('the default key scope explains reviewed additions and the explicit custom-model grant', () => {
  const html = render(null);
  assert.match(html, /type="radio"[^>]*checked=""/);
  assert.match(html, /All permitted models/);
  assert.match(html, /Includes reviewed models added later, within access limits\./);
  assert.match(html, /Custom models must be selected on this key or included in an inherited model list\./);
  assert.doesNotMatch(html, /Includes every model|unrestricted/);
  assert.deepEqual(soloVocabularyViolations(html.replace(/<[^>]+>/g, ' ')), []);
});


test('an inherited model ceiling keeps the unrestricted choice and excluded custom models disabled', () => {
  const html = render(['fixture/reviewed'], ['fixture/reviewed']);
  assert.match(html, /type="radio"[^>]*disabled=""/);
  assert.match(html, /<input type="checkbox" disabled=""\/><span class="mono">fixture\/custom<\/span>/);
});
