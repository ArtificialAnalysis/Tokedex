import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { isBudgetWindow } from './budgets.js';
import { AccessApiError } from './errors.js';
import { displayNameOf, isDistinct, isIntegerIn, isModelId, isTag, isTagList, MAX_TAGS } from './fields.js';

describe('shared field rules', () => {

  it('refuses a display name with the shared wording', () => {
    assert.equal(displayNameOf('ok', 'name', 64), 'ok');
    assert.throws(() => displayNameOf(' no', 'heldBy.label', 32), (error: unknown) => {
      assert.ok(error instanceof AccessApiError);
      assert.equal(error.code, 'validation_failed');
      assert.equal(error.message, 'heldBy.label must be 1 to 32 characters with no control characters or surrounding spaces');
      return true;
    });
  });

  it('checks tags one by one and as a distinct, bounded list', () => {
    assert.equal(isTag('team:platform'), true);
    assert.equal(isTag('Upper'), false);
    assert.equal(isTag('-lead'), false);
    assert.equal(isTagList([]), true);
    assert.equal(isTagList(['a', 'b']), true);
    assert.equal(isTagList(['a', 'a']), false);
    assert.equal(isTagList(['a', 7]), false);
    assert.equal(isTagList(Array.from({ length: MAX_TAGS + 1 }, (_, index) => `t${index}`)), false);
    assert.equal(isTagList('a'), false);
  });


  it('bounds model ids, integers and budget windows', () => {
    assert.equal(isModelId('openai/gpt-5'), true);
    assert.equal(isModelId(''), false);
    assert.equal(isModelId('m'.repeat(257)), false);
    assert.equal(isIntegerIn(5, 1, 5), true);
    assert.equal(isIntegerIn(0, 1, 5), false);
    assert.equal(isIntegerIn(1.5, 1, 5), false);
    assert.equal(isIntegerIn('3', 1, 5), false);
    assert.equal(isBudgetWindow('month'), true);
    assert.equal(isBudgetWindow('year'), false);
    assert.equal(isDistinct(['a', 'b']), true);
    assert.equal(isDistinct(['a', 'a']), false);
  });
});
