// The SDK receives only its ordinary public options and in-memory transport.
// Scope readiness to the same deployment set as the loopback reference.
// Keeping this on the authentication port leaves discovery, admission,
// ranking, fallback, translation and result projection untouched.
import { vi } from 'vitest';
import { Router } from '../../../../sdk/src/index.js';
import { observeStep, refusal } from '../../../../sdk/src/parity-observe.fixtures.js';
import { replayFetch, normalizeUpstreamRequest } from '../../../../sdk/src/parity.fixtures.js';

const fixture = vi.hoisted(() => ({}));
vi.mock('@tokedex/engine', async (load) => {
  const actual = await load();
  return {
    ...actual,
    createEngine(options) {
      if (!fixture.constructing || !options.compiled) return actual.createEngine(options);
      const { ports } = options.compiled;
      const auth = ports.authentication;
      return actual.createEngine({
        ...options,
        compiled: {
          ...options.compiled,
          ports: {
            ...ports,
            authentication: {
              ...auth,
              isReady(who, ...rest) {
                fixture.checked++;
                return fixture.ready.includes(who.deployment.deploymentId) && auth.isReady(who, ...rest);
              },
            },
          },
        },
      });
    },
  };
});

export function embedded(credentials, issuers, token) {
  let exchange;
  let now = Date.UTC(2026, 0, 2);
  fixture.constructing = true;
  const router = new Router({
    credentials,
    fetch: (...args) => (issuers.has(String(args[0])) ? token() : exchange(...args)),
    now: () => now,
  });
  fixture.constructing = false;
  return async (row) => {
    now += 3600000;
    fixture.ready = row.ready;
    fixture.checked = 0;
    const requests = [],
      turns = [];
    exchange = replayFetch(row.upstream, requests);
    const previous = {};
    for (const step of row.steps) {
      const decisions = [],
        served = [],
        projections = [];
      let record;
      try {
        const { result, reported, callIds } = await observeStep(router, step, previous, {
          onFidelityDecision: (decision) => decisions.push(structuredClone(decision)),
          onResponseProjectionReport: (report) => projections.push(structuredClone(report)),
          onServed: (s) => served.push(s.deployment),
        });
        record = reported === undefined ? { ok: true, result } : { ok: false, error: reported };
        if (row.handle && !turns.length) previous.nativeCallId = callIds[0];
      } catch (e) {
        record = {
          ok: false,
          error: {
            ...refusal(e).error,
            publicReason: e.publicReason,
            publicTool: e.publicTool,
            scope: e.scope,
            mediaType: e.mediaType,
          },
        };
      }
      turns.push({ ...record, decisions, served, projections, count: requests.length });
      if (!record.ok) break;
    }
    return {
      id: row.id,
      requests: requests.map(normalizeUpstreamRequest),
      turns,
      handle: previous.nativeCallId,
      checked: fixture.checked,
    };
  };
}
