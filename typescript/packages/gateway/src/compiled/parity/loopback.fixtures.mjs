// One curl process per batch. --next separates transfers, headers and
// bodies. All URLs point to the loopback server created by the test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { getInstalledRouterPlan } from '@tokedex/provider-runtime-assets/trusted-composition';
import { createCompiledGatewayApp } from '../app.js';
import { answerOutcome, parityGatewayDeps, stepRequest } from './gateway.fixtures.js';
import { parseSseText } from '../../../../sdk/src/parity.fixtures.js';

export async function loopback(credentials, state) {
  const plan = getInstalledRouterPlan();
  const deps = parityGatewayDeps(
    plan.input,
    credentials,
    (url, init) => state.exchange(url, init),
    (entry) => state.logs.set(entry.id, entry),
  );
  deps.sinks = state.metering.sinks;
  deps.compiled.composition = plan.createComposition();
  const auth = deps.compiled.ports.authentication;
  const ready = auth.isReady;
  auth.isReady = (who, ...args) => state.available(who.deployment) && ready(who, ...args);
  const { app, runtime } = createCompiledGatewayApp(deps);
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
  if (!server.listening) await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return {
    async run(steps, select) {
      const separator = randomUUID();
      const lines = steps.map((step) => {
        const { path, headers, body } = stepRequest(step, step.body);
        assert.ok(path.startsWith('/') && !path.includes('\n'));
        return [
          'silent',
          'show-error',
          'include',
          'globoff',
          'noproxy = "*"',
          'url = ' + JSON.stringify(base + path),
          ...Object.entries(headers).map(([k, v]) => 'header = ' + JSON.stringify(k + ': ' + v)),
          'data-raw = ' + JSON.stringify(JSON.stringify(body)),
          'write-out = ' + JSON.stringify(separator),
        ].join('\n');
      });
      let next = 0;
      const hook = () => select(next++);
      server.prependListener('request', hook);
      try {
        const child = spawn('curl', ['-q', '--config', '-'], { stdio: 'pipe' });
        let out = '',
          error = '';
        child.stdout.setEncoding('utf8').on('data', (part) => (out += part));
        child.stderr.setEncoding('utf8').on('data', (part) => (error += part));
        const done = once(child, 'close');
        child.stdin.end(lines.join('\nnext\n') + '\n');
        const [exitCode] = await done;
        assert.equal(exitCode, 0, error);
        assert.equal(next, steps.length, 'one loopback request per step');
        const responses = out.split(separator);
        assert.equal(responses.pop(), '');
        assert.equal(responses.length, steps.length);
        return responses.map((raw, i) => decode(steps[i], raw));
      } finally {
        server.removeListener('request', hook);
      }
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await runtime.close();
    },
  };
}

function decode(step, raw) {
  const i = raw.indexOf('\r\n\r\n');
  assert.ok(i >= 0, 'curl returned HTTP headers');
  const [headline, ...lines] = raw.slice(0, i).split('\r\n');
  const status = Number(headline.split(' ')[1]);
  const headers = Object.fromEntries(
    lines.map((line) => [line.slice(0, line.indexOf(':')).toLowerCase(), line.slice(line.indexOf(':') + 1).trim()]),
  );
  const text = raw.slice(i + 4);
  const response = {
    status,
    headers,
    ...(headers['content-type']?.includes('text/event-stream')
      ? { events: parseSseText(text) }
      : { body: JSON.parse(text) }),
  };
  return { headers, text, status, ...answerOutcome(step.operation, response) };
}
