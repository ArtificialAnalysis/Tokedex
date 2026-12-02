import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

import {
  evaluateRunStreamVector,
  type RunStreamVectorExpected,
  type WrittenRunStreamVectorCase,
} from './run-stream-conformance.js';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const VECTOR_PATH = join(
  SCRIPT_DIR,
  '..',
  '..',
  '..',
  '..',
  'conformance',
  'vectors',
  'run',
  'stream-events.json'
);

const suite = JSON.parse(readFileSync(VECTOR_PATH, 'utf8')) as {
  readonly cases: ReadonlyArray<WrittenRunStreamVectorCase>;
};

function jsonValue(value: RunStreamVectorExpected): unknown {
  return JSON.parse(JSON.stringify(value));
}

describe('run stream conformance vectors', () => {
  for (const testCase of suite.cases) {
    it(testCase.name, async () => {
      assert.deepEqual(jsonValue(await evaluateRunStreamVector(testCase)), testCase.expected);
    });
  }
});
