// Which gateway test files need Postgres or Redis: every one that reads
// TOKEDEX_TEST_DATABASE_URL or TOKEDEX_TEST_REDIS_URL, itself or through a
// test-local module that does (such as access/replicas.fixtures.ts). The
// `@tokedex/gateway:database` project runs exactly these, with the services
// of vitest.services.ts; the `@tokedex/gateway` project runs the rest. A new
// database test therefore lands in the database project by reading one of
// those variables, with nothing to register.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GATEWAY = dirname(fileURLToPath(import.meta.url));

/** The gateway's source files under `src/`, as `src/...` paths, and their text. */
function sources(): Map<string, string> {
  const paths = readdirSync(join(GATEWAY, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.ts'))
    .map((path) => `src/${path.replaceAll('\\', '/')}`);
  return new Map(paths.map((path) => [path, readFileSync(join(GATEWAY, path), 'utf8')]));
}

/** The test files, as `src/...` paths, that need a database or Redis. */
export function databaseTests(files: Map<string, string> = sources()): string[] {
  const gated = new Set([...files].filter(([, text]) => /TOKEDEX_TEST_(?:DATABASE|REDIS)_URL/u.test(text)).map(([path]) => path));
  for (let grew = true; grew;) {
    grew = false;
    const imports = [...gated]
      .filter((path) => !path.endsWith('.test.ts'))
      .map((path) => new RegExp(`['"/]${path.slice(path.lastIndexOf('/') + 1, -'.ts'.length).replace(/\./gu, '\\.')}\\.js['"]`, 'u'));
    for (const [path, text] of files) {
      if (!gated.has(path) && imports.some((pattern) => pattern.test(text))) {
        gated.add(path);
        grew = true;
      }
    }
  }
  return [...gated].filter((path) => path.endsWith('.test.ts')).sort();
}

/** The secret-leak canary, which runs as a project of its own. */
export const CANARY_TEST = 'src/sentinel-canary.test.ts';
