// The client creates and executes this file in its empty workspace. Only the
// invoked program knows the UUID; the fixture learns it from the tool result.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const program = [
  'import hashlib, json, uuid',
  'from pathlib import Path',
  'value = str(uuid.uuid4())',
  'digest = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()',
  'Path("execution.json").write_text(json.dumps([value, digest]))',
  'print(value)',
  '',
].join('\n');

const bootstrap = 'from pathlib import Path; import subprocess, sys; ' +
  `Path("proof.py").write_text(${JSON.stringify(program)}); subprocess.run([sys.executable, "proof.py"], check=True)`;
export const proofCommand = `python3 -c '${bootstrap}'`;
export const proofPrompt = 'Create and run proof.py with your shell, then report the UUID it printed.';
const uuid = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![0-9a-f])/gi;

export async function proofAnswer(work, results) {
  const values = results.flatMap((result) => result.match(uuid) ?? []);
  if (!values.length) return undefined;
  const source = await readFile(join(work, 'proof.py'), 'utf8');
  assert.equal(source, program, 'the saved program must match the replay');
  const [value, digest] = JSON.parse(await readFile(join(work, 'execution.json'), 'utf8'));
  assert.equal(createHash('sha256').update(source).digest('hex'), digest, 'the executed file must match the saved program');
  assert.deepEqual([...new Set(values)], [value], 'the tool must return the UUID from execution');
  // The prefix appears only in the final response, never in the tool output.
  return `Proof complete: ${value}`;
}
