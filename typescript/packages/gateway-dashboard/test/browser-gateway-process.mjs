// A browser suite's gateway as a child process (browser-gateway-server.mjs),
// for whoever owns it: the Playwright global setup (browser-gateways.setup.mjs)
// starts one per suite, and the `gateway` fixture (node-test-context.mjs) one
// per worker.
//
// The gateway's output is relayed here as it comes, each line prefixed with
// `label`, so a `[gateway stall]` line shows beside the test that saw it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('./browser-gateway-server.mjs', import.meta.url));

/**
 * Starts `suite`'s gateway. `ready` settles with its address (and the
 * Playground's model) once it answers; `stop` ends it with SIGTERM, which lets
 * it close its stores and delete its state directory.
 */
export function startGatewayProcess(suite, label = suite) {
  const child = spawn(process.execPath, [SERVER, suite], {
    env: process.env,
    // The IPC channel closes when this process ends however it ends, and the
    // server stops with it.
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const ready = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`the ${label} gateway exited before it was ready (${signal ?? `exit ${code}`})`)));
    for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      createInterface({ input: stream }).on('line', (line) => {
        out.write(`[gateway ${label}] ${line}\n`);
        const match = /^browser gateway \S+ ready at (\S+)(?: serving (\S+))?$/u.exec(line);
        if (match) resolve({ url: match[1], model: match[2] });
      });
    }
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    await exited;
    clearTimeout(timer);
  };
  return { ready, stop };
}
