import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { CompiledDeployment } from '@tokedex/provider-configuration';
import { CompiledBindingError } from './compiled-bindings.js';
import { deploymentMessagesWire } from './messages-wire.js';
import { testCatalogue } from '../../../provider-configuration/src/catalogue-file.fixtures.js';
import { selectGroup, traits } from '../../../provider-configuration/src/catalogue-traits.fixtures.js';
import type { MessagesNativeBlock } from '@tokedex/provider-configuration/native-registry/anthropic-messages';

const original: CompiledDeployment = structuredClone(selectGroup(testCatalogue(), traits.onProviderApi('anthropic-messages')).deployments[0]!);

test('Messages wire reader strict-parses its registered block before returning wire values', () => {
  assert.deepEqual(deploymentMessagesWire(original), (original.native as MessagesNativeBlock).messagesWire);
  for (const kind of ['native-extra', 'wire-extra', 'bad-enum', 'wire-missing', 'field-missing'] as const) {
    const deployment = structuredClone(original), native = deployment.native as MessagesNativeBlock;
    if (kind === 'native-extra') Object.assign(native, { unreviewed: true });
    if (kind === 'wire-extra') Object.assign(native.messagesWire, { unreviewed: true });
    if (kind === 'bad-enum') Object.assign(native.messagesWire, { disabledThinking: 'nonsense' });
    if (kind === 'wire-missing') Reflect.deleteProperty(native, 'messagesWire');
    if (kind === 'field-missing') Reflect.deleteProperty(native.messagesWire, 'disabledThinking');
    assert.throws(() => deploymentMessagesWire(deployment), (error: unknown) => error instanceof CompiledBindingError && /invalid Messages native block/.test(error.message), kind);
  }
});
