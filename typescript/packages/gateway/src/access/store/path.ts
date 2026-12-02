// Where the embedded access store lives. Kept apart from the store itself so
// the composition root can name the file (for its describe line and the
// ignored-variable warning) without loading the store module.

import { join } from 'node:path';
import type { EnvSource } from '@tokedex/engine';

export const ACCESS_STORE_FILE = 'access.sqlite';
export const ACCESS_STORE_PATH_ENV = 'TOKEDEX_ACCESS_STORE_PATH';

/** The access store file, which the embedded spend ledger shares: the override, or `access.sqlite` in the state directory. */
export function accessStorePath(env: EnvSource, storeDir: string): string {
  const override = env[ACCESS_STORE_PATH_ENV]?.trim();
  return override !== undefined && override !== '' ? override : join(storeDir, ACCESS_STORE_FILE);
}
