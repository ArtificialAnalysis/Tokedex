import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, test } from 'vitest';
import { validateCatalogueFile } from '@tokedex/provider-configuration/catalogue-file';
import { cataloguePath, fixtureCredentials, retainAuthorityClosure } from './authority.mjs';
import { TOOL_NAME, customToolCells, customToolWire, runCustomTool } from './custom-tool-roundtrip.mjs';
import { functionCallFixture, nativeCustomCallFixture } from './custom-tool-fixtures.mjs';
import { nativeFixture } from './fixtures.mjs';
import { consumeGateway } from './gateway-consumer.mjs';
import { SURFACES } from './live-cell.mjs';
import { closeConsumers, consume } from './parity.mjs';

const { compiled } = validateCatalogueFile(JSON.parse(await readFile(cataloguePath, 'utf8')));
// Every wire and transport a caller's custom tool crosses, on the first deployment that uses it.
const wires = (clientDialect) => new Map(customToolCells(compiled, clientDialect).reverse().map((cell) => [customToolWire(cell), cell]));
const clients = [
  { client: 'Chat', resource: 'chat.completions', cells: wires('openai.chat-completions'), request: { messages: [{ role: 'user', content: 'Store it.' }], tools: [{ type: 'custom', custom: { name: TOOL_NAME } }] } },
  { client: 'Responses', resource: 'responses', cells: wires('openai.responses'), request: { input: 'Store it.', store: false, tools: [{ type: 'custom', name: TOOL_NAME }] } },
];
// The real authorizer exchanges this ephemeral service account for a recorded token.
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const serviceAccount = JSON.stringify({
  type: 'service_account', private_key_id: 'fixture-key-id', client_email: 'fixture-robot@fixture-project.iam.gserviceaccount.example',
  private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
});
const token = { json: { access_token: 'fixture-token', expires_in: 3600, token_type: 'Bearer' } };
const text = '*** Begin Patch\n+"quoted" \\ λ\n*** End Patch\n';
const receipt = 'R-4821';

const credentialsOf = (cell) => fixtureCredentials({ deployments: compiled.deployments.filter(({ deploymentId }) => deploymentId === cell.deploymentId) }, cell.tokenEndpoint ? serviceAccount : 'fixture-key');
const sendOn = (surface) => (command) => surface === 'gateway' ? consumeGateway(command) : consume(surface, command);

afterAll(closeConsumers);
for (const surface of SURFACES) {
  for (const { client, resource, cells, request } of clients) {
    for (const [wire, cell] of cells) {
      test(`${surface} carries a ${client} custom tool and its result over ${wire}`, async () => {
        const credentials = credentialsOf(cell);
        // Gemini may send no call id.
        for (const id of cell.dialect === 'google.generate-content' ? ['provider-call', undefined] : ['provider-call']) {
          for (const streamed of [false, true]) {
            const call = (cell.native ? nativeCustomCallFixture : functionCallFixture)(cell, streamed, { id, name: TOOL_NAME, text });
            // One router keeps its access token for the next turn; Python and Rust open one for each.
            const signsIn = (turn) => cell.tokenEndpoint !== undefined && (turn === 0 || surface === 'python' || surface === 'rust');
            const answers = [call, nativeFixture(cell, streamed, receipt)].map((answer, turn) => signsIn(turn) ? [token, answer] : [answer]);
            const outcome = await runCustomTool({ surface, cell, authority: compiled, credentials, streamed, text, receipt, answers });
            assert.equal(outcome.exactInput, true);
            assert.equal(outcome.reply, receipt);
          }
        }
      });
      if (cell.native) continue;
      test(`${surface} refuses a ${client} custom tool under strict before ${wire} is called`, async () => {
        for (const operation of ['create', 'stream']) {
          const call = { operation: `native.${resource}.${operation}`, input: { model: cell.alias, ...request } };
          const command = { authority: retainAuthorityClosure(compiled, [cell.groupId]), credentials: credentialsOf(cell), providers: [cell.providerId], fixtures: [] };
          const refused = await sendOn(surface)(surface === 'gateway' ? { ...command, calls: [call], nativeHeaders: { 'x-tokedex-fidelity-policy': 'strict' } } : { ...command, calls: [{ ...call, fidelity: 'strict' }] });
          assert.equal(refused.ok, false);
          assert.deepEqual(refused.requests, []);
          assert.match(JSON.stringify(refused.error), /custom.tool|only at best effort|\btools?\b/iu);
        }
      });
    }
  }
}

test('a cancelled round trip starts no second turn, and a refusal cannot hide a request for another model', async () => {
  const cell = clients[0].cells.values().find(({ dialect, native, tokenEndpoint }) => dialect === 'openai.chat-completions' && !native && tokenEndpoint === undefined);
  const call = functionCallFixture(cell, false, { id: 'provider-call', name: TOOL_NAME, text });
  for (const surface of ['gateway', 'typescript']) {
    const run = (answers, options) => runCustomTool({ surface, cell, authority: compiled, credentials: credentialsOf(cell), streamed: false, text, receipt, answers, ...options });
    const pass = new AbortController();
    let turns = 0;
    await assert.rejects(run([[call], [nativeFixture(cell, false, receipt)]], { signal: pass.signal, onExchange: () => { turns++; pass.abort(); } }), { name: 'AbortError' });
    assert.equal(turns, 1);
    const unpaid = [[{ status: 402, json: { error: { message: 'Payment required' } } }]];
    await assert.rejects(run(unpaid), (error) => error.fault === 'provider' && error.dispatchMiss === undefined);
    await assert.rejects(run(unpaid, { cell: { ...cell, upstreamModelId: 'another-model' } }), { fault: 'translation', dispatchMiss: true });
    // The second turn's request must carry the call and its result, however the provider answers it.
    const second = (change = () => {}) => run([[call], ...unpaid], { onExchange: ({ turn, dispatches }) => { if (turn === 1) change(dispatches[0].body); } });
    await assert.rejects(second(), (error) => error.fault === 'provider' && error.dispatchMiss === undefined);
    for (const change of [
      (body) => { body.messages.pop(); },
      (body) => { body.messages.at(-1).tool_call_id = 'another-call'; },
      (body) => { for (const message of body.messages) for (const made of message.tool_calls ?? []) made.id = 'another-call'; },
      (body) => { body.tools = []; },
      (body) => { body.messages.shift(); },
    ]) await assert.rejects(second(change), { fault: 'translation', dispatchMiss: true });
  }
});
