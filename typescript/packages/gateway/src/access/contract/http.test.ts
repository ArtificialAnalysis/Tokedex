import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { AccessApiError } from './errors.js';
import { describeError, onlyFields } from './http.js';

function refusal(run: () => void): { readonly param: unknown; readonly message: string } {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof AccessApiError);
    assert.equal(error.code, 'validation_failed');
    return { param: error.details.param, message: error.message };
  }
  assert.fail('expected a refusal');
}

describe('onlyFields', () => {
  it('accepts a body of allowed fields', () => {
    onlyFields({ name: 'x' }, ['name', 'tags']);
    onlyFields({}, ['name'], 'budget');
  });

  it('names a stray body field by itself', () => {
    assert.deepEqual(refusal(() => onlyFields({ name: 'x', nmae: 'y' }, ['name'])), { param: 'nmae', message: 'unknown field "nmae"' });
    assert.deepEqual(refusal(() => onlyFields({ nmae: 'y' }, ['name'], '')), { param: 'nmae', message: 'unknown field "nmae"' });
  });

});

describe('describeError', () => {
  it('follows the cause chain, bounded, saying each cause once', () => {
    assert.equal(describeError('plain'), 'plain');
    assert.equal(describeError(new Error('alone')), 'alone');
    const root = new Error('SQLITE_CANTOPEN: unable to open database file');
    assert.equal(describeError(new Error('access store at /x could not be opened', { cause: root })), 'access store at /x could not be opened: SQLITE_CANTOPEN: unable to open database file');
    // A wrapper that already quotes its cause, as the store wrappers do, is not repeated.
    const quoting = new Error(`access store at /x could not be opened: ${root.message}`, { cause: root });
    assert.equal(describeError(new Error('the boot failed', { cause: quoting })), `the boot failed: ${quoting.message}`);
    // A cycle ends, and a long chain stops after a few links.
    const looped = new Error('a');
    (looped as { cause?: unknown }).cause = new Error('b', { cause: looped });
    assert.equal(describeError(looped), 'a: b');
    let deep: Error = new Error('e0');
    for (let index = 1; index <= 10; index += 1) deep = new Error(`e${index}`, { cause: deep });
    assert.equal(describeError(deep), 'e10: e9: e8: e7: e6');
  });
});
