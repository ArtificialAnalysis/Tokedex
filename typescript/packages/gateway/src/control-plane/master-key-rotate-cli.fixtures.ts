// The master-key rotate and gateway-binary command suites' shared fixtures:
// a seeded throwaway home, the real binary run with no terminal, and the rotate
// operation run in process. Every case runs against a throwaway `HOME` with the
// verifier root pinned, for the reason master-key-rotate-cli.test.ts gives.
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { seedStoreOnce } from '../config/seeded-store.fixtures.js';
import { createSplitConfigStore } from '../config/split-store.js';
import { BUILT_CLI } from '../built-cli.fixtures.js';
import { runLocal } from '../compiled/built-cli.fixtures.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import type { StoreState } from '../config/store-state.js';
import { MASTER_KEY_ENV } from './master-key-provisioning.js';
import { TEST_VERIFIER_ROOT, testEnv } from '../test-env.fixtures.js';

const CLI_ENTRY = BUILT_CLI;
const CLI_TIMEOUT_MS = 30_000;

export const OLD_KEY = 'OLD-MASTER-SENTINEL-a1b2c3-0123456789';
export const NEW_KEY = 'NEW-MASTER-SENTINEL-d4e5f6-0123456789';
const PROVIDER_SECRET_MARKER = '[REDACTED:secret-value]';

// The suite's pinned root, handed explicitly to every child process and every
// operation this file runs — so a verifier computed here is checkable there.
export const ENV = testEnv();

/**
 * A store as first-run init leaves it: master key stored as a verifier,
 * provider credential SEALED. The sealed row is inert here — nothing opens it —
 * but it must survive the rotate byte-for-byte, which is what makes an inert
 * row the right fixture: any change to it is a change nothing asked for.
 */
function seededStoreDoc(): Record<string, unknown> {
  return {
    config: {
      server: { port: 4000, masterKeyVerifier: computeMasterKeyVerifier(OLD_KEY, ENV) },
      virtualKeys: [{ keyId: '01JAAAAAAAAAAAAAAAAAAAAAAA', verifier: 'hmac1:v1:abc', allowedModels: ['openai/gpt-5.6-sol'] }],
    },
    keys: {},
    sealedKeys: {
      OPENAI_API_KEY: {
        schemaVersion: 1,
        ciphertext: 'Y3Q',
        nonce: 'bm9uY2U',
        algorithm: 'AES-256-GCM',
        wrappedDek: 'ZGVr',
        kekId: PROVIDER_SECRET_MARKER,
        kekVersion: 1,
        aad: {
          tenantId: 'local',
          credentialBindingId: 'OPENAI_API_KEY',
          providerSlot: 'openai/api-key',
          credentialVersion: 2,
          schemaVersion: 1,
        },
        createdAt: '2026-08-05T10:00:00.000Z',
        rewrappedAt: null,
      },
    },
    credentialVersions: { OPENAI_API_KEY: 2 },
  };
}

export interface CliRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Run the real gateway binary with NO terminal on stdin — what `docker run`
 * without `-it`, a CI step and a piped invocation all look like.
 */
function runCliWithEnv(
  home: string,
  args: ReadonlyArray<string>,
  baseEnv: NodeJS.ProcessEnv,
  extraEnv: Readonly<Record<string, string>> = {}
): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      HOME: home,
      USERPROFILE: home,
      TOKEDEX_VERIFIER_ROOT: TEST_VERIFIER_ROOT,
      ...extraEnv,
    };
    // Explicitly cleared unless a case supplies it: a developer running the
    // suite with a real master key exported would otherwise silently skip the
    // arm under test.
    if (extraEnv[MASTER_KEY_ENV] === undefined) delete env[MASTER_KEY_ENV];

    const child = spawn(process.execPath, [CLI_ENTRY, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the CLI hung for ${CLI_TIMEOUT_MS}ms on \`${args.join(' ')}\`\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, CLI_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(deadline);
      resolve({ code, stdout, stderr });
    });
  });
}

export function runCli(home: string, args: ReadonlyArray<string>, extraEnv: Readonly<Record<string, string>> = {}): Promise<CliRun> {
  return runCliWithEnv(home, args, process.env, extraEnv);
}

export function runIsolatedCli(
  home: string,
  args: ReadonlyArray<string>,
  extraEnv: Readonly<Record<string, string>> = {}
): Promise<CliRun> {
  return runCliWithEnv(home, args, {}, extraEnv);
}

/**
 * The journal's RECORD LOG, parsed — deliberately not `existsSync(events/)`.
 *
 * The coordinator opens before the prompt, so a refused rotate legitimately
 * leaves `events/` and its ownership manifest behind. Asserting the directory
 * away is how the preflight gets "tidied" back into the phantom-credential defect
 * it exists to kill. Only the records matter.
 */
export async function eventRecords(home: string): Promise<Array<Record<string, unknown>>> {
  const path = join(home, '.tokedex', 'events', 'control-active.jsonl');
  const raw = await readFile(path, 'utf8').catch(() => '');
  return raw
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export function combinedOutput(result: CliRun): string {
  return `${result.stdout}${result.stderr}`;
}

function compiledStore(doc: Record<string, unknown>): Record<string, unknown> {
  const compiled = initializeAdminState(doc as unknown as StoreState, createInstalledCompiledGatewayAuthority());
  return { ...doc, adminConfiguration: compiled.adminConfiguration, compiledAuthoring: compiled.compiledAuthoring };
}

async function writeStore(storePath: string, doc: Record<string, unknown>): Promise<void> {
  if (doc['adminConfiguration'] !== undefined) {
    const installed = createInstalledCompiledGatewayAuthority();
    await createSplitConfigStore(createFileDocumentPairStore(storePath), ENV, installed).write({ ...doc, catalogueAuthoring: installed.authoring } as unknown as StoreState);
  } else await writeFile(storePath, JSON.stringify(doc, null, 2));
}

const writeSeededStore = seedStoreOnce('master-key-rotate', (storePath) => writeStore(storePath, compiledStore(seededStoreDoc())));

export async function withSeededHome(
  body: (home: string, storePath: string) => Promise<void>,
  doc?: Record<string, unknown>
): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'aa-gw-rotate-'));
  const storePath = join(home, '.tokedex', 'config.json');
  try {
    await mkdir(join(home, '.tokedex'), { recursive: true });
    await (doc === undefined ? writeSeededStore(storePath) : writeStore(storePath, doc));
    await body(home, storePath);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** Rotate the store in `home` through its operation, with no terminal. */
export function rotate(home: string, extraEnv: Readonly<Record<string, string>> = {}): Promise<Record<string, unknown>> {
  return runLocal('master-key.rotate', { store: join(home, '.tokedex', 'config.json') },
    { ...ENV, HOME: home, USERPROFILE: home, TOKEDEX_OBSERVABILITY: 'off', ...extraEnv });
}

/** The boundary's plain refusal: kind and message, never a class. */
export function refusal(error: unknown): { kind: string; message: string } {
  return error as { kind: string; message: string };
}
