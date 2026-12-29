// Shared by the `tokedex-gateway <verb>` suites (run.test.ts and the run-*.test.ts
// files), a few cases to a file so that no one file holds every built-CLI run
// and keeps the whole test run waiting on one process: synthetic embedded
// stores in throwaway homes, and the built CLI as a real process.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sealArtifact } from '@tokedex/provider-configuration';
import { computeMasterKeyVerifier } from '../auth/master-key.js';
import { authoringDigest } from '../compiled/admin-configuration.js';
import { initializeAdminState } from '../compiled/admin-lifecycle.js';
import { BUILT_CLI_ENTRY, endWithTest, runToExit } from '../compiled/built-cli.fixtures.js';
import { createInstalledCompiledGatewayAuthority } from '../compiled/installed-authority.js';
import { createFileDocumentPairStore } from '../config/file-document-pair.js';
import { seedStoreOnce } from '../config/seeded-store.fixtures.js';
import { createSplitConfigStore } from '../config/split-store.js';
import { ADMIN_COMMANDS, walkAdminCommands, type AdminNode } from './commands.js';


export const ROOT = 'e'.repeat(64);
export const OLD_KEY = 'synthetic-old-master-key-0123456789abcdef';
export const NEW_KEY = 'synthetic-new-master-key-0123456789abcdef';
export const PROVIDER_VALUE = 'synthetic-provider-value-4f7a2c';

export interface Run { readonly code: number | null; readonly stdout: string; readonly stderr: string }

export function home(): string {
  return mkdtempSync(join(realpathSync(tmpdir()), 'gateway-admin-'));
}

/** Only what each case names: no inherited credentials or stores. */
export function environment(root: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? '', HOME: root, TOKEDEX_OBSERVABILITY: 'off', ...extra };
}

export function storeEnv(root: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return environment(root, { TOKEDEX_VERIFIER_ROOT: ROOT, TOKEDEX_KEK_DIR: join(root, 'kek'), ...extra });
}

const seedStore = seedStoreOnce('admin-cli', async (path) => {
  const env = { TOKEDEX_VERIFIER_ROOT: ROOT };
  const installed = createInstalledCompiledGatewayAuthority();
  await createSplitConfigStore(createFileDocumentPairStore(path), env, installed).createIfAbsent(initializeAdminState({
    config: { server: { port: 0, masterKeyVerifier: computeMasterKeyVerifier(OLD_KEY, env) } },
  }, installed));
});

/** A store seeded under ROOT's verifier root, as first-run setup leaves one. */
export async function seeded(root: string): Promise<string> {
  const path = join(root, '.tokedex', 'config.json');
  await seedStore(path);
  return path;
}

/**
 * Store a catalogue that also holds a copy of one installed Group under a
 * synthetic public model, so this build's catalogue removes that model.
 * Returns the copied Group's client dialect.
 */
export function retire(store: string, publicModelId: string): string {
  const path = join(dirname(store), 'catalogue.json');
  const document = JSON.parse(readFileSync(path, 'utf8')) as { digest: string; authoring: { tenantConfiguration: Record<string, unknown> } };
  const { revision: _revision, contentDigest: _digest, ...tenant } = document.authoring.tenantConfiguration as { revision: unknown; contentDigest: unknown; deploymentGroups: Array<Record<string, unknown>> };
  const source = tenant.deploymentGroups[0]!;
  tenant.deploymentGroups = [...tenant.deploymentGroups, { ...source, groupId: 'synthetic-retired-group', publicModelId }];
  document.authoring.tenantConfiguration = sealArtifact('tenant-configuration.v1', tenant as never);
  document.digest = authoringDigest(document.authoring as never);
  writeFileSync(path, JSON.stringify(document));
  return String(source['clientDialectId']);
}

/** Removes the router plan digest the stored catalogue records, as a store written before plans were recorded, and returns it. */
export function dropStoredPlan(catalogue: string): string {
  const { detachedPlanDigest, ...document } = JSON.parse(readFileSync(catalogue, 'utf8'));
  assert.ok(detachedPlanDigest);
  writeFileSync(catalogue, JSON.stringify(document));
  return detachedPlanDigest;
}

/** The built gateway package at `target`, as a checkout or an install holds it: its own `dist`, the workspace's dependencies. */
export function installGatewayPackage(target: string): void {
  const installed = dirname(dirname(BUILT_CLI_ENTRY));
  mkdirSync(target, { recursive: true });
  cpSync(join(installed, 'dist'), join(target, 'dist'), { recursive: true });
  copyFileSync(join(installed, 'package.json'), join(target, 'package.json'));
  symlinkSync(join(installed, 'node_modules'), join(target, 'node_modules'), 'dir');
}

/** What `--quickstart` prints on stderr up to the end of its recovery guidance, where the gateway is stopped. */
export function startupGuidance(entry: string, cwd: string, env: Record<string, string>): Promise<string> {
  const startup = spawn(process.execPath, [entry, '--quickstart'], {
    cwd, env, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let output = '';
  endWithTest(startup, () => output);
  return new Promise<string>((resolve, reject) => {
    startup.stderr.on('data', (chunk: Buffer) => {
      output += String(chunk);
      if (output.includes('upgrade this gateway or restore a backup instead.')) startup.kill();
    });
    startup.once('error', reject);
    startup.once('close', () => resolve(output));
  });
}

/** The result data of a command that startup printed, run as an operator pastes it. */
export async function runPrinted(command: string, cwd: string, env: Record<string, string>): Promise<Record<string, any>> {
  const { code, stdout, stderr } = await runToExit('sh', ['-ec', command], { cwd, env });
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout).data;
}

/** With `open`, stdin is written but never ended, so a verb that reads it waits and then refuses. */
export function gateway(args: readonly string[], env: Record<string, string>, options: { input?: string; open?: boolean } = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BUILT_CLI_ENTRY, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.stdin.on('error', () => {});
    child.once('error', reject);
    child.once('close', (code) => { resolve({ code, stdout, stderr }); });
    if (options.open === true) child.stdin.write(options.input ?? '');
    else child.stdin.end(options.input);
  });
}

/** The error envelope is stderr's last line; backend warnings may precede it. */
export function errorCode(result: Pick<Run, 'stderr'>): unknown {
  try { return (JSON.parse(result.stderr.trim().split('\n').at(-1)!) as { error: { code: unknown } }).error.code; } catch { return undefined; }
}

export function files(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

export function nodes(node: AdminNode = ADMIN_COMMANDS): AdminNode[] {
  return node.kind === 'command' ? [node] : [node, ...node.children.flatMap((child) => nodes(child))];
}

// Each case below names every value-taking option it needs, with a value no
// check would read: a nonexistent credential file, an absent body file.
export function requiredArgs(path: readonly string[], root: string): string[] {
  const command = [...walkAdminCommands()].find((entry) => entry.path.join(' ') === path.join(' '))!;
  const args: string[] = [];
  for (const option of command.options.filter((entry) => entry.required === true)) {
    args.push(`--${option.name}`, option.kind === 'path' ? join(root, 'absent', `${option.name}.json`) : `synthetic-${option.name}`);
  }
  for (const [first] of command.exactlyOne) {
    const option = command.options.find((entry) => entry.name === first)!;
    args.push(`--${first}`, ...(option.kind === 'boolean' ? [] : option.kind === 'path' ? [join(root, 'absent', `${first}.file`)] : [`synthetic-${first}`]));
  }
  return args;
}
