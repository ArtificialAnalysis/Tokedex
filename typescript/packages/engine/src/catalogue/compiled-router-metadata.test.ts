import assert from 'node:assert/strict';
import { test } from 'vitest';
import {
  admitDefaultCompiledRouterMetadata,
  CompiledRouterMetadataError,
} from './compiled-router-metadata.js';


test('compiled router metadata consumes only the exact general default without mutation', () => {
  const request = {
    model: 'claude-sonnet-5',
    task_type: 'general',
    messages: [{ role: 'user', content: 'hello' }],
    unrelated: { retained: true },
  };
  const admitted = admitDefaultCompiledRouterMetadata(request);
  assert.deepEqual(admitted, {
    model: 'claude-sonnet-5',
    messages: [{ role: 'user', content: 'hello' }],
    unrelated: { retained: true },
  });
  assert.notStrictEqual(admitted, request);
  assert.deepEqual(request, {
    model: 'claude-sonnet-5',
    task_type: 'general',
    messages: [{ role: 'user', content: 'hello' }],
    unrelated: { retained: true },
  });
});

test('compiled router metadata rejects unsupported task routing before decoding', () => {
  for (const [value, code] of [
    ['coding', 'UnsupportedTaskType'],
    ['research', 'UnsupportedTaskType'],
    ['', 'UnsupportedTaskType'],
    [null, 'InvalidTaskType'],
    [1, 'InvalidTaskType'],
    [{ kind: 'general' }, 'InvalidTaskType'],
  ] as const) {
    assert.throws(
      () => admitDefaultCompiledRouterMetadata({ task_type: value }),
      (error: unknown) => error instanceof CompiledRouterMetadataError && error.code === code,
      String(value),
    );
  }
});
