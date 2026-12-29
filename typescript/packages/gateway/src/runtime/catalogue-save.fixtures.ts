import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Session } from 'node:inspector';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { createInMemoryAuditJournal } from '@tokedex/ports';
import { isInvokedAsMain } from '../../../../scripts/invoked-as-main.mjs';
import { workspacesComposition } from '../access/access.fixtures.js';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { createInstalledCompiledGatewayAuthority, type InstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { createSplitConfigStore } from '../config/split-store.js';
import { initialStoreState } from '../config/store-state.js';
import { testCredentialCustody } from '../control-plane/credential-custody.fixtures.js';
import { testEnv } from '../test-env.fixtures.js';
import type { Backends } from './backends.js';
import { startStandaloneServer } from './standalone.js';

// Precise V8 call coverage observes the real compiler and installed admission,
// including admissions inside resolve(), without replacing either boundary.
interface CoverageFunction { functionName: string; ranges: Array<{ startOffset: number; count: number }> }
interface CoverageScript { scriptId: string; url: string; functions: CoverageFunction[] }
export async function catalogueSaveProbe(installed: InstalledCompiledGatewayAuthority, saves: number, kind: 'sources' | 'addresses' = 'sources') {
  const dir = await mkdtemp('/tmp/catalogue-save-');
  const env = testEnv({ TOKEDEX_OBSERVABILITY: '0' });
  const documents = createFileDocumentPairStore(`${dir}/config.json`);
  const store = createSplitConfigStore(documents, env, installed);
  const randomUUID = crypto.randomUUID;
  let nonce = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++nonce).padStart(12, '0')}`;
  syncBuiltinESMExports();
  const session = new Session();
  session.connect();
  const post = promisify(session.post.bind(session)) as (method: string, params?: object) => Promise<unknown>;
  let server: Awaited<ReturnType<typeof startStandaloneServer>> | undefined;
  try {
    await store.createIfAbsent(initialStoreState(initializeAdminState({ config: {
      server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier('synthetic-master', env) },
    } }, installed)));
    server = await startStandaloneServer({ store, baseEnv: env, compiled: installed, custody: testCredentialCustody(),
      userManagement: workspacesComposition(),
      backends: { contract: { configShared: false, configPollIntervalMs: 0, continuationTtlMs: 60_000 },
        auditJournal: createInMemoryAuditJournal(), journalDir: '/synthetic/catalogue-save/events' } as unknown as Backends,
    });
    const call = async (path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${server!.port}${path}`, {
        method: body === undefined ? 'GET' : 'PATCH',
        headers: { authorization: 'Bearer synthetic-master', 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return text;
    };
    const view = JSON.parse(await call('/control/compiled/addresses')) as {
      sources: Array<{ groupId: string; clientDialectId: string; listed: boolean }>;
    };
    const sources = view.sources.filter((entry) => entry.listed);
    assert.ok(sources.length >= saves);
    await post('Debugger.enable');
    await post('Profiler.enable');
    await post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });
    const measurements = [];
    for (let index = 0; index < saves; index++) {
      await post('Profiler.takePreciseCoverage');
      const started = performance.now();
      const source = sources[index]!;
      const reply = kind === 'sources'
        ? await call(`/control/compiled/source-edits/${source.groupId}`, { listed: false })
        : await call('/control/compiled/addresses', { changes: [{ clientDialectId: source.clientDialectId,
          address: `synthetic-save-${index}`, entry: { target: { sourceGroupId: source.groupId }, replaces: null } }] });
      const elapsedMs = performance.now() - started;
      const coverage = await post('Profiler.takePreciseCoverage') as { result: CoverageScript[] };
      const admissionScript = coverage.result.find((script) => script.url.endsWith('/installed-authority.ts'));
      assert.ok(admissionScript, 'coverage must include the real installed authority');
      const { scriptSource } = await post('Debugger.getScriptSource', { scriptId: admissionScript.scriptId }) as { scriptSource: string };
      const declaration = /\bconst admit\s*=\s*(?:__name\(\s*)?/u.exec(scriptSource);
      assert.ok(declaration, 'identify the actual installed admission, not its public forwarding wrapper');
      const admissionOffset = declaration.index + declaration[0].length;
      const admission = admissionScript.functions.find((fn) => fn.ranges[0]!.startOffset === admissionOffset);
      assert.ok(admission, 'coverage must count the installed admission body');
      const calls = coverage.result.flatMap((script) => script.functions.map((fn) => ({
        url: script.url, name: fn.functionName, offset: fn.ranges[0]!.startOffset, count: fn.ranges[0]!.count,
      }))).filter((fn) => (fn.url.endsWith('/compiler/compile.js') && fn.name === 'compileProviderConfiguration') ||
        (fn.url === admissionScript.url && fn.offset === admissionOffset));
      const compiles = calls.filter((fn) => fn.name === 'compileProviderConfiguration').reduce((sum, fn) => sum + fn.count, 0);
      assert.ok(calls.some((fn) => fn.name === 'compileProviderConfiguration'), 'coverage must observe the compiler');
      const admissions = admission.ranges[0]!.count;
      const pair = await documents.read();
      const state = JSON.stringify(await store.read());
      const served = await call('/control/v1/catalogue/groups');
      measurements.push({ elapsedMs, compiles, admissions, calls, pair, state, served, reply });
    }
    return measurements;
  } finally {
    await post('Profiler.stopPreciseCoverage').catch(() => undefined);
    session.disconnect();
    await server?.close();
    crypto.randomUUID = randomUUID;
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
}

// Offline, production-sized one-save benchmark. Each sample starts with fresh
// isolated files and a fresh server; startup and evidence reads are not timed.
if (isInvokedAsMain(import.meta.url)) {
  const output = process.argv[2];
  assert.ok(output, 'provide an output JSON path');
  const installed = createInstalledCompiledGatewayAuthority();
  const samples = [];
  for (let index = 0; index < 5; index++) samples.push((await catalogueSaveProbe(installed, 1))[0]!);
  const medianMs = samples.map((sample) => sample.elapsedMs).sort((a, b) => a - b)[2];
  await writeFile(output, JSON.stringify({ medianMs, samples }, null, 2));
  console.log(JSON.stringify({ medianMs, samples: samples.map(({ elapsedMs, compiles, admissions }) => ({ elapsedMs, compiles, admissions })) }));
  if (process.argv[3] !== undefined) {
    const before = JSON.parse(await readFile(process.argv[3], 'utf8')) as { samples: typeof samples };
    assert.equal(before.samples.length, samples.length);
    for (const [index, sample] of samples.entries()) {
      for (const field of ['pair', 'state', 'served', 'reply'] as const) {
        assert.deepEqual(sample[field], before.samples[index]![field], `sample ${index}: exact ${field} bytes`);
      }
    }
    console.log('All five samples have byte-identical operator/catalogue documents, derived state JSON, served catalogue and admin reply bodies.');
  }
}
