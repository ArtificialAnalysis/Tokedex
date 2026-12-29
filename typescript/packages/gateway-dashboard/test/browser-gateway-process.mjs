// A Playwright worker's side of browser-gateway-host.mjs, the process its
// gateways run in (the `gateway` fixtures in node-test-context.mjs).
//
// The gateway's output is relayed here as it comes, each line prefixed with
// `label`, so a `[gateway stall]` line shows beside the test that saw it.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const HOST = fileURLToPath(new URL('./browser-gateway-host.mjs', import.meta.url));

/**
 * Starts the process. `start` answers with a gateway of a `kind` (see
 * `startBrowserGateway`): a fresh one, or, to `share`, the one the last test
 * shared. `changes` says what the test made it change, `stop` ends it, and
 * `end` the process.
 *
 * With a `seed`, the gateway holds what `seed(gateway)` put in a fresh one,
 * and `seeded` is what that answered. The seed runs once; each gateway starts
 * from a copy of what it left.
 */
export function gatewayHost(label) {
  const child = fork(HOST, { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const waiting = new Map();
  let ended;
  const fail = (error) => {
    ended = error;
    for (const { reject } of waiting.values()) reject(error);
    waiting.clear();
  };
  child.once('error', fail);
  child.once('exit', (code, signal) => fail(new Error(`the ${label} gateway process ended (${signal ?? `exit ${code}`})`)));
  child.on('message', ({ id, result, error }) => {
    const request = waiting.get(id);
    waiting.delete(id);
    if (error === undefined) request?.resolve(result);
    else request?.reject(new Error(error));
  });
  for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    createInterface({ input: stream }).on('line', (line) => out.write(`[gateway ${label}] ${line}\n`));
  }
  let requests = 0;
  const ask = (request, options) => new Promise((resolve, reject) => {
    if (ended !== undefined) return reject(ended);
    const id = ++requests;
    waiting.set(id, { resolve, reject });
    child.send({ id, request, options });
  });
  const seeds = new Map();
  const seeded = async (kind, seed) => {
    if (!seeds.has(seed)) {
      const left = await seed(await ask('start', { kind }));
      const name = `seed ${seeds.size + 1}`;
      await ask('keep', { name });
      seeds.set(seed, { name, left });
    }
    const { name, left } = seeds.get(seed);
    return { ...await ask('start', { kind, from: name }), seeded: structuredClone(left) };
  };
  return {
    start: ({ kind, seed, share = false }) => (seed === undefined ? ask('start', { kind, share }) : seeded(kind, seed)),
    changes: () => ask('changes'),
    stop: () => ask('stop'),
    async end() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(timer);
    },
  };
}
