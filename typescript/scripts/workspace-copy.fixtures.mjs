import { constants } from 'node:fs';
import { cp } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const tokedex = fileURLToPath(new URL('../../', import.meta.url));
// The dashboard build reads docs and docs-website, and the CLI release check reads the scanner pin and rules.
const COPIED = new Set(['typescript', 'docs', 'docs-website', 'scripts', '.gitleaks.toml', 'LICENSE']);
// Callers install and build in the copy, because other tests rebuild the live outputs.
const NOT_COPIED = new Set(['node_modules', 'dist', '.next', 'out', 'next-env.d.ts', '.local']);
const DASHBOARD_OUTPUTS = new Set(['frontend/generated', 'frontend/public/docs-search.json']
  .map((path) => join('typescript/packages/gateway-dashboard', path)));

export async function copyPublicTree(destination) {
  await cp(tokedex, destination, {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (source) => {
      const path = relative(tokedex, source);
      if (path === '') return true;
      const name = basename(source);
      return COPIED.has(path.split(sep)[0]) && !NOT_COPIED.has(name) && !DASHBOARD_OUTPUTS.has(path) &&
        path !== join('typescript', 'apps') && path !== join('typescript', 'scripts', 'catalogue') &&
        !name.startsWith('.env') && !name.endsWith('.tsbuildinfo');
    },
  });
  return join(destination, 'typescript');
}
