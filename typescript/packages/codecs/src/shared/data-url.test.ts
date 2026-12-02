import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { parseBase64DataUrl } from './data-url.js';

describe('base64 data URLs', () => {
  it('reads the type before any parameter, and the data after the comma', () => {
    assert.deepEqual(parseBase64DataUrl('data:application/pdf;base64,JVBERi0='), { mediaType: 'application/pdf', data: 'JVBERi0=' });
    assert.deepEqual(parseBase64DataUrl('data:application/pdf;name=report.pdf;base64,JVBERi0='), { mediaType: 'application/pdf', data: 'JVBERi0=' });
    assert.deepEqual(parseBase64DataUrl('DATA:image/png; name=a.png ;BASE64,SGk='), { mediaType: 'image/png', data: 'SGk=' });
  });


  it('reads nothing from a percent-encoded data URL, a typeless one or another URL', () => {
    for (const value of ['data:text/plain,Hi', 'data:text/plain;charset=utf-8,Hi', 'data:;base64,SGk=', 'data:text/plain;base64', 'https://example.test/a.pdf']) {
      assert.equal(parseBase64DataUrl(value), undefined, value);
    }
  });
});
