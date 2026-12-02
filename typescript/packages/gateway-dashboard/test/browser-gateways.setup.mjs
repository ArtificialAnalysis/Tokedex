// Playwright global setup: one fresh built gateway per browser suite (each
// Playwright project), each its own process (browser-gateway-server.mjs), all
// started at once. Playwright's own `webServer` starts its servers one after
// another, which costs a gateway boot per suite before the first test, and
// starts every one of them however few projects run.
//
// Each gateway's address (and the Playground's model) is set in this
// process's environment, which the workers inherit, as
// TOKEDEX_TEST_URL_<SUITE>. Their output is relayed here as it comes, each
// line prefixed with its suite, so a `[gateway stall]` line shows beside the
// test that saw it. Teardown stops them with SIGTERM, which lets each close
// its stores and delete its state directory.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('./browser-gateway-server.mjs', import.meta.url));

/** The variable holding `suite`'s gateway address. */
export function gatewayUrlVariable(suite) {
  return `TOKEDEX_TEST_URL_${suite.toUpperCase().replaceAll('-', '_')}`;
}

function startGateway(suite) {
  const child = spawn(process.execPath, [SERVER, suite], {
    env: process.env,
    // The IPC channel closes when this process ends however it ends, and the
    // server stops with it.
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const ready = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`the ${suite} gateway exited before it was ready (${signal ?? `exit ${code}`})`)));
    for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      createInterface({ input: stream }).on('line', (line) => {
        out.write(`[gateway ${suite}] ${line}\n`);
        const match = /^browser gateway \S+ ready at (\S+)(?: serving (\S+))?$/u.exec(line);
        if (match) resolve({ url: match[1], model: match[2] });
      });
    }
  });
  return { suite, child, ready };
}

/**
 * The projects `--project` selects on this run's command line, as Playwright
 * reads it (each flag takes one or more names, `*` matching anything), or
 * every project when it selects none. The setup is handed every project.
 */
export function selectedProjects(names, argv = process.argv) {
  const patterns = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index].startsWith('--project=')) patterns.push(argv[index].slice('--project='.length));
    else if (argv[index] === '--project') while (argv[index + 1] !== undefined && !argv[index + 1].startsWith('-')) patterns.push(argv[++index]);
  }
  if (patterns.length === 0) return names;
  const matchers = patterns.map((pattern) => new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')).join('.*')}$`, 'iu'));
  return names.filter((name) => matchers.some((matcher) => matcher.test(name)));
}

export default async function globalSetup(config) {
  const gateways = selectedProjects([...new Set(config.projects.map((project) => project.name))]).map(startGateway);
  const stop = async () => {
    await Promise.all(gateways.map(async ({ child }) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(timer);
    }));
  };
  try {
    for (const { suite, ready } of gateways) {
      const { url, model } = await ready;
      process.env[gatewayUrlVariable(suite)] = url;
      if (model !== undefined) process.env.TOKEDEX_TEST_PLAYGROUND_MODEL = model;
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}
