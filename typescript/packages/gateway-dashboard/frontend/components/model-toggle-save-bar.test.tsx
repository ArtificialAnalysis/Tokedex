/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ModelToggleSaveBar } from './model-toggle-save-bar.js';

const actions = { onSave: () => undefined, onDiscard: () => undefined, onRefresh: () => undefined };

test('unsaved model changes offer one Save and Discard action with the changed row count', () => {
  const html = renderToStaticMarkup(<ModelToggleSaveBar {...actions} count={3} phase="dirty" error="" />);
  assert.match(html, /Unsaved changes/);
  assert.match(html, /3 rows changed/);
  assert.match(html, />Save changes<\/button>/);
  assert.match(html, />Discard changes<\/button>/);
  assert.doesNotMatch(html, /disabled=""/);
});


test('write errors retain a Save action while oversized batches explain their limit before any write', () => {
  const failure = renderToStaticMarkup(<ModelToggleSaveBar {...actions} count={2} phase="save-error" error="The settings changed elsewhere." />);
  assert.match(failure, /role="alert"/);
  assert.match(failure, /The settings changed elsewhere/);
  assert.match(failure, />Save changes<\/button>/);
  const oversized = renderToStaticMarkup(<ModelToggleSaveBar {...actions} count={257} phase="dirty" error="" />);
  assert.match(oversized, /Save up to 256 rows/);
  assert.match(oversized, /disabled=""[^>]*>Save changes/);
});

test('the save bar discloses concrete model changes as escaped text and removes stale review after save', () => {
  const props = { ...actions, count: 1, error: '', changes: ['team/<chat> (fixture.chat): Accept requests on → off'] };
  const html = renderToStaticMarkup(<ModelToggleSaveBar {...props} phase="dirty" />);
  assert.match(html, /<details class="models-change-details"><summary>Review changed models and API formats<\/summary>/);
  assert.match(html, /team\/&lt;chat&gt;/);
  assert.doesNotMatch(html, /<chat>/);
  assert.match(html, />Save changes<\/button>/);
  const saved = renderToStaticMarkup(<ModelToggleSaveBar {...props} phase="refreshing" />);
  assert.doesNotMatch(saved, /Review changed|Accept requests/);
});
