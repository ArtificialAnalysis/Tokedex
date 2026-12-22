import { constants } from 'node:fs';
import { cp } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const tokedex = fileURLToPath(new URL('../../', import.meta.url));
// The dashboard build reads docs and docs-website, and the CLI release check reads the scanner pin and rules.
const COPIED = new Set(['typescript', 'docs', 'docs-website', 'scripts', '.gitleaks.toml', 'LICENSE']);
// The copy takes no build output: other tests rebuild it in the live workspace, and a fresh public install has none.
const BUILD_OUTPUTS = new Set(['dist', '.next', 'out', 'next-env.d.ts']);
const DASHBOARD_OUTPUTS = new Set(['frontend/generated', 'frontend/public/docs-search.json']
  .map((path) => join('typescript/packages/gateway-dashboard', path)));

export async function copyPublicTree(destination) {
  // Retain installed dependencies, but never source them through symlinks
  // back into the original workspace.
  await cp(tokedex, destination, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (source) => {
      const path = relative(tokedex, source);
      if (path === '') return true;
      const parts = path.split(sep);
      const name = basename(source);
      const buildOutput = !parts.includes('node_modules') &&
        (BUILD_OUTPUTS.has(name) || name.endsWith('.tsbuildinfo') || DASHBOARD_OUTPUTS.has(path));
      return COPIED.has(parts[0]) && !buildOutput &&
        path !== join('typescript', 'apps') && path !== join('typescript', 'scripts', 'catalogue') &&
        !name.startsWith('.env') && name !== '.local';
    },
  });
  return join(destination, 'typescript');
}
