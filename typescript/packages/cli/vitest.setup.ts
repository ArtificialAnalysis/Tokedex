// Each test file's worker gets its own private temporary directory (mode 0700,
// from mkdtemp) and points TMPDIR at it, so every `tmpdir()` the tests and the
// CLI under test call lands there. The directory is a real path: the CLI's
// profile custody refuses a root below a symlink, and macOS's default tmpdir
// sits below the `/var` symlink. Removed when the file's tests finish.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll } from 'vitest';

const directory = mkdtempSync(join(realpathSync(tmpdir()), 'tokedex-cli-test-'));
process.env.TMPDIR = directory;

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});
