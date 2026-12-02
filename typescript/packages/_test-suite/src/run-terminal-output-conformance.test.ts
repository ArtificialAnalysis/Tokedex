import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';

import {
  evaluateRunTerminalOutputVector,
  type RunTerminalOutputExpected,
  type WrittenRunTerminalOutputCase,
} from './run-terminal-output-conformance.js';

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
  'terminal-output.json'
);

const suite = JSON.parse(readFileSync(VECTOR_PATH, 'utf8')) as {
  readonly cases: ReadonlyArray<WrittenRunTerminalOutputCase>;
};

function jsonValue(value: RunTerminalOutputExpected): unknown {
  return JSON.parse(JSON.stringify(value));
}

describe('run terminal-output conformance vectors', () => {
  for (const testCase of suite.cases) {
    it(testCase.name, async () => {
      assert.deepEqual(jsonValue(await evaluateRunTerminalOutputVector(testCase)), testCase.expected);
    });
  }
});
