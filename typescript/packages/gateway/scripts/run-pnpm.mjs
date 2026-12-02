import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * @param {readonly string[]} args
 * @param {string} cwd
 * @param {string} [launcher]
 */
export async function runPnpm(args, cwd, launcher = process.env.npm_execpath) {
  // Keep the calling pnpm version when packing outside the workspace. Corepack
  // supplies a JavaScript entry point, while standalone pnpm supplies a binary.
  const command = launcher ?? 'pnpm';
  const isJavaScript = /\.[cm]?js$/i.test(command);
  const result = await run(
    isJavaScript ? process.execPath : command,
    isJavaScript ? [command, ...args] : args,
    { cwd, timeout: 180_000 },
  );
  return result.stdout;
}
