import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const packageDirectory = fileURLToPath(new URL('./', import.meta.url));
rmSync(new URL('./dist/', import.meta.url), { recursive: true, force: true });
rmSync(new URL('./tsconfig.tsbuildinfo', import.meta.url), { force: true });

const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const result = spawnSync(pnpm, ['exec', 'tsc', '-b'], {
  cwd: packageDirectory,
  stdio: 'inherit',
});
if (result.status !== 0) process.exit(result.status ?? 1);
