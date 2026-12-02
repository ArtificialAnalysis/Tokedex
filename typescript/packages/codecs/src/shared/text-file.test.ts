import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { FidelityError } from '@tokedex/core/ir';
import { textFileContent, textFileMime } from './text-file.js';

describe('text files', () => {
  it('takes text, structured-text and source types with no charset other than UTF-8', () => {
    for (const mediaType of ['text/plain', 'TEXT/CSV', 'text/markdown; charset=UTF-8', 'application/json', 'application/ld+json', 'application/xml', 'application/yaml', 'application/x-yaml', 'application/x-ndjson', 'application/javascript', 'application/sql']) {
      assert.equal(textFileMime(mediaType), true, mediaType);
    }
    for (const mediaType of ['text/plain; charset=utf-16', 'application/pdf', 'application/octet-stream', 'image/svg+xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '', undefined, null]) {
      assert.equal(textFileMime(mediaType), false, String(mediaType));
    }
  });

  it('reads strict UTF-8, and refuses other bytes at the part', () => {
    assert.equal(textFileContent('R3LDvMOfZQ==', '$.input[0].content[0]'), 'Grüße');
    assert.throws(() => textFileContent('//4=', '$.input[0].content[0]'), (error: unknown) => error instanceof FidelityError && error.issues[0]?.path === '$.input[0].content[0]');
  });

});
