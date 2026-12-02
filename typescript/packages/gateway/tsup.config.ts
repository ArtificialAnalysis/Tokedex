import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'tsup';

// The bundled dashboard runtime resolves this package's root from
// import.meta.url and reads the generated dashboard files from `dist/assets/`;
// nothing else writes that directory and `clean: true` wipes it on every build,
// so the bundle step copies them in itself.
const DASHBOARD_ASSET_SOURCE = fileURLToPath(new URL('../gateway-dashboard/dist/assets/', import.meta.url));

function copyDashboardAssets(outDir: string): void {
  const target = join(resolve(outDir), 'assets');
  mkdirSync(target, { recursive: true });
  if (!existsSync(join(DASHBOARD_ASSET_SOURCE, 'manifest.json'))) {
    throw new Error('gateway dashboard export missing; run pnpm build:gateway-dashboard before bundling');
  }
  cpSync(DASHBOARD_ASSET_SOURCE, target, { recursive: true });
}

// Bundles the gateway into a self-contained package: all `@tokedex/*`
// internal deps are inlined (so the published package has zero workspace
// dependencies to resolve), while the genuine runtime deps stay external and
// are declared in package.json. This is what makes the gateway installable
// directly from git, before the packages are published to npm.
export default defineConfig((options) => ({
  // index = embed API, cli = bin, healthcheck = the image's HEALTHCHECK.
  // dashboard/client is the one asset the runtime reads from disk
  // (dist/dashboard/client.js, served to the browser), so it must land in the
  // bundle at that exact path.
  entry: {
    index: 'src/index.ts', cli: 'src/cli.ts', 'compiled/node': 'src/compiled/node.ts',
    'dashboard/client': 'src/dashboard/client.ts', healthcheck: 'src/healthcheck.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node20',
  // Inline every internal package; keep real runtime deps external.
  noExternal: [/^@tokedex\//],
  // The database drivers stay external: the adapters inlined into the CLI
  // bundle import them, and an embedded gateway never loads them. So does the
  // mail library, imported by spend alerts on their first email.
  external: ['hono', '@hono/node-server', 'yaml', 'zod', 'pg', 'kysely', 'ioredis', 'nodemailer'],
  // esbuild would otherwise rewrite `node:sqlite` to a bare `sqlite` import,
  // which resolves to nothing at runtime.
  removeNodeProtocol: false,
  // JS-only for the interim git-installable build: the embed API's public
  // types pull in `@tokedex/core` types that the dts bundler won't inline
  // across the workspace symlinks, and a half-inlined .d.ts is worse than none.
  // Proper types are a pre-npm-release item.
  dts: false,
  clean: true,
  splitting: false,
  sourcemap: false,
  shims: false,
  onSuccess: async () => {
    copyDashboardAssets(options.outDir ?? 'dist');
  },
}));
