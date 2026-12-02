import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { narrowAdminAddress, narrowAdminClientDialectId } from './admin-configuration.js';
import { PUBLIC_MODEL_ID_MAX_LENGTH, parsePublicModelId } from './public-model-id.js';

describe('public model ids', () => {

  it('refuses each invalid shape with its own reason', () => {
    for (const [value, problem] of [
      [7, 'must be a string'],
      ['', 'must not be empty'],
      ['x'.repeat(PUBLIC_MODEL_ID_MAX_LENGTH + 1), `must be at most ${PUBLIC_MODEL_ID_MAX_LENGTH} characters`],
      ['aa/openai\n', 'must not contain control characters'],
      ['aa/\u0000openai', 'must not contain control characters'],
      ['aa/openai\u007f', 'must not contain control characters'],
      ['\u0085aa/new', 'must not contain control characters'],
      ['aa/\u0080new', 'must not contain control characters'],
      ['aa/new\u009f', 'must not contain control characters'],
      ['\u2800aa/new', 'must not contain invisible characters'],
      ['aa/\u2800new', 'must not contain invisible characters'],
      ['aa/\ud800new', 'must not contain unpaired surrogates'],
      ['aa/new\udc00', 'must not contain unpaired surrogates'],
      ['\ue000aa/new', 'must not contain private-use characters'],
      ['aa/\u{f0000}new', 'must not contain private-use characters'],
      [' aa/new', 'must not start or end with whitespace'],
      ['aa/new ', 'must not start or end with whitespace'],
      ['\u00a0aa/new', 'must not start or end with whitespace'],
      ['aa/new\u3000', 'must not start or end with whitespace'],
      ['\u2028aa/new', 'must not start or end with whitespace'],
      ['aa\u2028new', 'must not contain line or paragraph separators'],
      ['aa\u2029new', 'must not contain line or paragraph separators'],
      ['\u200baa/new', 'must not contain invisible characters'],
      ['aa/\u200bnew', 'must not contain invisible characters'],
      ['\ufeffaa/new', 'must not start or end with whitespace'],
      ['aa/\ufeffnew', 'must not contain invisible characters'],
      ['aa\u00ad/new', 'must not contain invisible characters'],
      ['aa/\u202enew', 'must not contain invisible characters'],
      ['\u3164aa/new', 'must not contain invisible characters'],
      ['aa/new\ufe0f', 'must not contain invisible characters'],
      ['aa/\u0600new', 'must not contain invisible characters'],
      ['\ufdd0aa/new', 'must not contain invisible characters'],
      ['\ufffeaa/new', 'must not contain invisible characters'],
      ['\u{10ffff}aa/new', 'must not contain invisible characters'],
      ['\u{1d159}aa/new', 'must not contain invisible characters'],
      ['\u{16fe4}aa/new', 'must not contain invisible characters'],
    ] as const) {
      assert.deepEqual(parsePublicModelId(value), { success: false, problem });
    }
  });


  it('names the admin field in the refusal', () => {
    assert.throws(() => narrowAdminAddress('aa/openai\t'), /admin configuration address must not contain control characters/u);
    assert.throws(() => narrowAdminAddress(''), /admin configuration address must not be empty/u);
    assert.throws(() => narrowAdminAddress(' aa/new'), /admin configuration address must not start or end with whitespace/u);
    assert.throws(() => narrowAdminAddress('\u200baa/new'), /admin configuration address must not contain invisible characters/u);
    assert.throws(() => narrowAdminAddress('\u0085aa/new'), /admin configuration address must not contain control characters/u);
    assert.throws(() => narrowAdminAddress('\u2800aa/new'), /admin configuration address must not contain invisible characters/u);
    assert.throws(() => narrowAdminAddress('\ud800aa/new'), /admin configuration address must not contain unpaired surrogates/u);
    assert.throws(() => narrowAdminAddress('\ue000aa/new'), /admin configuration address must not contain private-use characters/u);
  });
});

describe('admin slugs', () => {
  it('accepts registry ids and refuses anything else with an example of the shape', () => {
    assert.equal(narrowAdminClientDialectId('openai.chat-completions'), 'openai.chat-completions');
    for (const bad of ['Chat', 'openai..chat', '-chat', 'chat_', '', 'x'.repeat(257), 7]) {
      assert.throws(
        () => narrowAdminClientDialectId(bad),
        /dialect id must be a lowercase slug such as "team-default" or "openai\.chat-completions"/u,
        String(bad),
      );
    }
  });
});
