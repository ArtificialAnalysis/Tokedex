import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The gateway CLI as `pnpm build` writes it, which is what these tests spawn. */
export const BUILT_CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

const GATEWAY_PROJECT = fileURLToPath(new URL('../tsconfig.json', import.meta.url));

/** The projects `tsc -b --dry --verbose` says a build would rebuild. */
export function staleProjects(dryRunOutput: string): string[] {
  return [...dryRunOutput.matchAll(/A non-dry build would build project '([^']+)'/gu)].map((match) => match[1]!);
}

function dryBuild(): string {
  // The compiler `pnpm build` runs: the workspace root's `tsc` bin, from its `@typescript/native` alias.
  const root = createRequire(new URL('../../../package.json', import.meta.url));
  const native = root.resolve('@typescript/native/package.json');
  const tsc = join(dirname(native), (root(native) as { bin: { tsc: string } }).bin.tsc);
  return execFileSync(process.execPath, [tsc, '-b', '--dry', '--verbose', GATEWAY_PROJECT], { encoding: 'utf8' });
}

/**
 * Refuses to test an old build: without this, running one of these files after
 * editing gateway or dependency source would spawn the last-built CLI and pass
 * or fail on code that is no longer there.
 */
export function assertBuiltCliIsCurrent(dryRun: () => string = dryBuild): void {
  const advice = 'Run `pnpm build:refs` (or `pnpm build`) in typescript/ first; `pnpm test` does.';
  if (!existsSync(BUILT_CLI)) throw new Error(`${BUILT_CLI} does not exist. ${advice}`);
  const output = dryRun();
  const stale = staleProjects(output);
  if (stale.length > 0) throw new Error(`dist/cli.js is older than its source (${stale.join(', ')} would be rebuilt). ${advice}`);
  // Passing needs tsc to say so, so output it words differently fails rather than passes.
  if (!/Project '[^']*packages\/gateway\/tsconfig\.json' is up to date/u.test(output)) {
    throw new Error(`could not tell from \`tsc -b --dry --verbose\` whether dist/cli.js is current:\n${output}\n${advice}`);
  }
}
