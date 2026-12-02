import { join } from 'node:path';

import {
  RUN_VECTOR_CASES,
  evaluateRunVector,
  type WrittenRunVectorCase,
} from './run-conformance.js';
import {
  RUN_TERMINAL_OUTPUT_CASES,
  evaluateRunTerminalOutputVector,
  type WrittenRunTerminalOutputCase,
} from './run-terminal-output-conformance.js';
import {
  RUN_STREAM_VECTOR_CASES,
  evaluateRunStreamVector,
  type WrittenRunStreamVectorCase,
} from './run-stream-conformance.js';

type WriteJson = (absPath: string, data: unknown) => void;

export interface RunExportResult {
  readonly suite: 'run';
  readonly files: ReadonlyArray<string>;
  readonly count: number;
}

export async function exportRunVectors(vectorsDir: string, writeJson: WriteJson): Promise<RunExportResult> {
  const dir = join(vectorsDir, 'run');
  const cases: WrittenRunVectorCase[] = [];
  for (const testCase of RUN_VECTOR_CASES) {
    cases.push({ ...testCase, expected: await evaluateRunVector(testCase) });
  }

  writeJson(join(dir, 'behavior.json'), {
    note:
      'Buffered run orchestration conformance. Inputs are authored as language-neutral scripted provider/tool data; expected results are generated through the real TypeScript run() implementation. See spec/run.md.',
    cases,
  });
  const terminalOutputCases: WrittenRunTerminalOutputCase[] = [];
  for (const testCase of RUN_TERMINAL_OUTPUT_CASES) {
    terminalOutputCases.push({ ...testCase, expected: await evaluateRunTerminalOutputVector(testCase) });
  }
  writeJson(join(dir, 'terminal-output.json'), {
    note:
      'Structured terminal-output conformance for buffered run(). Inputs use portable JSON-Schema fixtures adapted to each language native schema type. Expected results and errors are generated through the real TypeScript implementation. See spec/run.md.',
    cases: terminalOutputCases,
  });
  const streamCases: WrittenRunStreamVectorCase[] = [];
  for (const testCase of RUN_STREAM_VECTOR_CASES) {
    streamCases.push({ ...testCase, expected: await evaluateRunStreamVector(testCase) });
  }
  writeJson(join(dir, 'stream-events.json'), {
    note:
      'Streaming run-event conformance. Expected event projections are generated through the real TypeScript runStream() implementation; diagnostic messages and causes are intentionally omitted from error events. See spec/run-stream.md.',
    cases: streamCases,
  });
  writeJson(join(dir, 'index.json'), {
    suite: 'run',
    files: ['behavior.json', 'terminal-output.json', 'stream-events.json'],
  });

  return {
    suite: 'run',
    files: ['behavior.json', 'terminal-output.json', 'stream-events.json'],
    count: cases.length + terminalOutputCases.length + streamCases.length,
  };
}
