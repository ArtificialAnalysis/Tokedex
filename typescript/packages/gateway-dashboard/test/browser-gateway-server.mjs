// The gateway of one browser suite, as its own process: the Playwright global
// setup (browser-gateways.setup.mjs) starts one per suite and stops it with SIGTERM.
//
//   node test/browser-gateway-server.mjs <suite>
//
// prints `browser gateway <suite> ready at <url>` (and, for the Playground,
// the model it serves) once the gateway answers, and `[gateway stall]` lines
// on stderr while its event loop or libuv pool falls behind.
// TOKEDEX_TEST_MASTER_KEY names the master key, or one is made up and printed.
import assert from 'node:assert/strict';
import { BROWSER_GATEWAY_SUITES, startBrowserGateway } from './browser-gateway.mjs';

const [suite, ...extra] = process.argv.slice(2);
assert.ok(suite !== undefined && extra.length === 0, `Usage: node test/browser-gateway-server.mjs <${BROWSER_GATEWAY_SUITES.join('|')}>`);
const gateway = await startBrowserGateway(suite, process.env.TOKEDEX_TEST_MASTER_KEY ? { masterKey: process.env.TOKEDEX_TEST_MASTER_KEY } : {});
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await gateway.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
// Started by browser-gateways.setup.mjs, it stops when that process ends.
process.on('disconnect', stop);
if (!process.env.TOKEDEX_TEST_MASTER_KEY) console.log(`master key ${gateway.masterKey}`);
console.log(`browser gateway ${suite} ready at ${gateway.base}${gateway.playgroundModel ? ` serving ${gateway.playgroundModel}` : ''}`);
