import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, test } from 'vitest';
import { validateCatalogueFile } from '../../typescript/packages/provider-configuration/dist/catalogue-file.js';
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
