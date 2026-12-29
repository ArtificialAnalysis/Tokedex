// Points our package names at their TypeScript source, for a Vitest project that also loads a package's internal modules from source.
// Without it the package name would load the built copy beside the source one, and neither copy knows what the other admitted.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));

type Target = string | Record<string, string>;
interface Manifest { name: string; exports?: Record<string, Target>; imports?: Record<string, Target> }

const exact = (specifier: string): RegExp => new RegExp(`^${specifier.replaceAll('.', '\\.')}$`, 'u');

/** An alias from every entry point of our packages, and every `#` import, to the source file its build comes from. */
export function sourceAliases(): { find: RegExp; replacement: string }[] {
  const homes = ['packages', 'packages/providers'].flatMap((folder) => readdirSync(join(ROOT, folder)).map((name) => join(ROOT, folder, name)));
  return homes.filter((home) => existsSync(join(home, 'package.json'))).flatMap((home) => {
    const { name, exports = {}, imports = {} } = JSON.parse(readFileSync(join(home, 'package.json'), 'utf8')) as Manifest;
    const entries = [...Object.entries(exports).map(([entry, target]) => [name + entry.slice(1), target] as const), ...Object.entries(imports)];
    return entries.flatMap(([specifier, target]) => {
      const built = typeof target === 'string' ? target : target['import'] ?? target['default'];
      const source = built === undefined ? '' : join(home, built.replace(/^\.\/dist\//u, 'src/').replace(/\.js$/u, '.ts'));
      return source.endsWith('.ts') && existsSync(source) ? [{ find: exact(specifier), replacement: source }] : [];
    });
  });
}
