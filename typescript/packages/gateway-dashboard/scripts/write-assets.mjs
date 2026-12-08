import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FALLBACK_DASHBOARD_HTML } from '../dist/fallback.js';
import { DOCUMENTATION_MANIFEST } from '../dist/documentation.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'frontend', 'out');
const out = join(root, 'dist', 'assets');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
cpSync(source, out, { recursive: true });
// A complete export is one atomic delivery unit in every gateway variant. An incomplete
// installation falls back at / rather than serving HTML with missing chunks.
function files(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = prefix + entry.name;
    if (entry.isDirectory()) return files(join(dir, entry.name), path + '/');
    if (!entry.isFile() || path.endsWith('.map')) throw new Error(`Unexpected export member: ${path}`);
    return [path];
  }).sort();
}
const manifest = files(out);
const routes = [
  '', 'providers/', 'models/', 'vkeys/', 'playground/', 'observability/', 'usage/', 'events/',
  // The user-management pages; each says so and loads nothing on a gateway
  // without user management.
  'account/', 'members/', 'pricing/', 'api-keys/', 'spend/', 'settings/', 'workspaces/', 'alerts/',
  // Where Slack sends the browser back to from Add to Slack: SLACK_INSTALL_REDIRECT_PATH.
  'alerts/slack/',
  // Where `tdx auth login` sends the browser to approve its code.
  'cli-sign-in/',
  // Where a change a person's access token staged is approved.
  'approve/',
  'docs/', ...DOCUMENTATION_MANIFEST.map(({ slug }) => `docs/${slug}/`),
];
for (const route of routes) {
  if (!manifest.includes(route + 'index.html')) throw new Error(`Missing exported route ${route}`);
}
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
writeFileSync(join(out, 'fallback.html'), FALLBACK_DASHBOARD_HTML);
