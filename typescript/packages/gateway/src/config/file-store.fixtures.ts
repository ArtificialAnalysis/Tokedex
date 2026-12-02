import type { EnvSource } from '@tokedex/engine';
import type { AdminInstalledAuthority } from '../compiled/admin-lifecycle.js';
import { createFileDocumentPairStore } from './file-document-pair.js';
import { createSplitConfigStore } from './split-store.js';
import { defaultTestAuthority } from '../compiled/installed-authority.fixtures.js';

export function createTestFileStore(path: string, env: EnvSource, installed: AdminInstalledAuthority = defaultTestAuthority()) {
  return { ...createSplitConfigStore(createFileDocumentPairStore(path), env, installed), path };
}
