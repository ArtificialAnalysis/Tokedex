import { singleWireOperation } from '../../typescript/packages/provider-configuration/dist/group-operations.js';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { createConsumer } from './engine-consumer.mjs';
import { consume, closeConsumers } from './parity.mjs';
import { nativeFixture } from './fixtures.mjs';
import { packageProvenance } from './provenance.mjs';
import { assertReasoningPayloadSafety, reasoningObservation } from './reasoning-matrix.mjs';

/** Independent canonical calls share only an engine composition, never captures or diagnostics. */
export async function reasoningBatch(target, cells, environment = process.env) {
  const spec = target.coreProvider;
  const fixture = nativeFixture({ dialect: spec?.dialect ?? singleWireOperation(target.group).providerDialectId, upstreamModelId: spec?.model ?? target.deployment.wireModelId ?? target.deployment.upstreamModelId }, false);
  const configuration = spec === undefined
    ? { authority: target.authority, credentials: { [target.deployment.credentialResolverRef.reference]: 'obvious-fixture-key' }, observeFidelity: true }
    : { coreProvider: spec, credentials: { [spec.credential]: 'obvious-fixture-key' }, observeFidelity: true };
  const commands = cells.map(cell => ({ operation: cell.operation, input: cell.input, fidelity: cell.policy, observeFidelity: true, fixtures: [fixture], ...(cell.admission === undefined ? {} : { admission: cell.admission }) }));
  const result = {};
  const ts = createConsumer(configuration);
  result.typescript = [];
  for (const command of commands) result.typescript.push(await ts(command));
  for (const language of ['python', 'rust']) {
    const output = await consume(language, { ...configuration, independentCalls: commands, fixtures: commands.map(() => fixture) }, environment);
    assert.equal(output.ok, true, JSON.stringify(output));
    assert.equal(output.independentOutputs.length, cells.length);
    result[language] = output.independentOutputs;
  }
  return result;
}

/** Stream every raw observation; a large permutation inventory must never truncate. */
export async function runReasoningBatches(inventory, directory, environment = process.env) {
  await mkdir(directory, { recursive: true });
  await writeFile(`${directory}/results.ndjson`, '');
  const languages = ['typescript', 'python', 'rust'];
  const provenanceBefore = await packageProvenance(languages, environment, 'engine');
  const mismatches = [];
  let executedCount = 0;
  try {
    for (const target of inventory.targets) {
      const cells = inventory.cells.filter(cell => cell.target === target.dialect);
      for (let offset = 0; offset < cells.length; offset += 64) {
        const batch = cells.slice(offset, offset + 64);
        const outputs = await reasoningBatch(target, batch, environment);
        const rows = [];
        for (const [index, cell] of batch.entries()) {
          const row = { ...cell, outputs: Object.fromEntries(languages.map(language => [language, outputs[language][index]])) };
          for (const language of languages) {
            const output = row.outputs[language];
            try {
              assertReasoningPayloadSafety(cell, output);
              for (const request of output.requests) for (const token of cell.forbidden ?? []) {
                assert.ok(!JSON.stringify(request.body).includes(token), `foreign payload dispatched: ${token}`);
              }
              assert.deepStrictEqual(reasoningObservation(output), reasoningObservation(row.outputs.typescript));
              assert.equal(output.requests.length, output.ok ? 1 : 0);
              if (!output.ok) assert.deepStrictEqual(output.decisions, []);
              if (cell.admission !== undefined) {
                assert.deepStrictEqual(output.admissions, row.outputs.typescript.admissions);
                assert.equal(output.admissions.length, output.ok ? 1 : 0);
                for (const admission of output.admissions) {
                  assert.equal(admission.dispatches, 0);
                  if (cell.admission.mode === 'async-accept') assert.equal(admission.dispatchesBeforeResolve, 0);
                }
              }
            } catch (error) { mismatches.push({ id: cell.id, language, difference: error.message }); }
          }
          rows.push(JSON.stringify(row));
        }
        await appendFile(`${directory}/results.ndjson`, `${rows.join('\n')}\n`);
        executedCount += batch.length;
        process.stdout.write(`${executedCount}/${inventory.cells.length} cells; ${mismatches.length} differences\n`);
        await writeFile(`${directory}/progress.json`, `${JSON.stringify({ executedCount, mismatchCount: mismatches.length })}\n`);
      }
    }
  } finally { closeConsumers(); }
  const provenanceAfter = await packageProvenance(languages, environment, 'engine');
  assert.deepStrictEqual(provenanceAfter, provenanceBefore);
  const report = { inventoryCount: inventory.cells.length, executedCount, observations: executedCount * 3,
    provenanceBefore, provenanceAfter, rawResults: 'results.ndjson', mismatches };
  await writeFile(`${directory}/results.json`, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(`${directory}/check.json`, `${JSON.stringify({ inventoryCount: inventory.cells.length, executedCount, observations: report.observations, mismatchCount: mismatches.length, complete: executedCount === inventory.cells.length }, null, 2)}\n`);
  return report;
}
