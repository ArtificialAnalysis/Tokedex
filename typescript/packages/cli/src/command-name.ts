import { readFileSync } from 'node:fs';
import { basename, extname, posix } from 'node:path';

const { bin, version, gatewayExecutable } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { bin?: unknown; version?: unknown; gatewayExecutable?: unknown };
if (!bin || typeof bin !== 'object' || Array.isArray(bin)) throw new Error('The CLI package must declare its executables in a bin object.');
const names = Object.keys(bin);
const targets = new Set(Object.values(bin).map((target) => typeof target === 'string' ? posix.normalize(target) : target));
// JS's $ anchor also accepts a final line terminator; trimming must change nothing.
if (names.length === 0 || targets.size !== 1 || typeof [...targets][0] !== 'string'
  || names.some((name) => !/^[a-z][a-z0-9-]*$/u.test(name) || name.trim() !== name)) {
  throw new Error('The CLI package must declare one or more names for one executable, each named with lowercase ASCII letters, digits and hyphens, starting with a letter.');
}

// npm links each name to the same file, so the invoked link names the command; a direct run gets the first name.
const entry = process.argv[1] ?? '';
const invoked = basename(entry, extname(entry));
export const commandName = names.includes(invoked) ? invoked : names[0]!;

if (typeof version !== 'string' || version === '') throw new Error('The CLI package must declare its version.');
export const cliVersion = version;

// Only the installed CLI manifest selects the external executable.
if (typeof gatewayExecutable !== 'string' || !/^@tokedex\/[a-z][a-z0-9-]*$/u.test(gatewayExecutable) || gatewayExecutable.trim() !== gatewayExecutable) {
  throw new Error('The CLI package must declare a scoped gateway executable.');
}
export const gatewayPackage = gatewayExecutable;
