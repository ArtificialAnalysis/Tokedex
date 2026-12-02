import assert from 'node:assert/strict';
import { test } from 'vitest';
import { PROVIDER_FILE_URL_ORIGINS } from '../../../codecs/src/shared/provider-file-url-schemes.generated.js';
import { nativeProviderFileUris, requestedProviderFileUris } from './provider-file-uris.js';

const [origin] = [...PROVIDER_FILE_URL_ORIGINS.keys()];
const file = `${origin}/v1beta/files/fixture`;

test('a canonical request names the file URIs its media parts carry, and none its text mentions', () => {
  assert.deepEqual(requestedProviderFileUris({
    model: 'm',
    input: [{ type: 'message', role: 'user', content: [
      { type: 'input_text', text: `see ${file}` },
      { type: 'input_file', source: { type: 'url', url: file, mediaType: 'application/pdf' } },
      { type: 'input_image', source: { type: 'url', url: 'https://images.test/cat.png' } },
      { type: 'input_image', source: { type: 'url', url: 'ms://elsewhere' } },
    ] }],
  }), [{ path: '$.input[0].content[1].source', url: file }]);
});

test('a native body names every fileUri on a reviewed origin, however deep', () => {
  assert.deepEqual(nativeProviderFileUris({
    requests: [{ body: { contents: [{ parts: [{ fileData: { fileUri: file } }, { text: file }] }] } }, { body: { file_uri: file } }],
    other: { fileUri: 'https://images.test/cat.png' },
  }).map((entry) => entry.path).sort(), ['$.requests[0].body.contents[0].parts[0].fileData.fileUri', '$.requests[1].body.file_uri']);
  assert.deepEqual(nativeProviderFileUris(undefined), []);
});
