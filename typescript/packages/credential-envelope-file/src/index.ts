// @tokedex/credential-envelope-file — local-file KEK custody behind the
// KeyWrapper port. The OSS default, so a self-hoster gets BYOK that survives a
// restart with no cloud account and no configuration:
//
//   const wrapper = new FileKeyWrapper({ dir: '/var/lib/tokedex/auth' });
//   const envelope = await sealEnvelope(secret, aad, wrapper);
//
// Node 20+ only — it owns a `0600` file, and a Cloudflare Worker has no
// filesystem. Read the threat model in `file-key-wrapper.ts` before recommending
// this tier to anyone: it defends a stolen database, not a stolen filesystem.

export {
  FileKeyWrapper,
  FileKekUnavailableError,
  KEK_FILE_FORMAT,
  KEK_FILE_NAME,
  type FileKeyWrapperOptions,
} from './file-key-wrapper.js';

// The atomic+durable secret-file writer, shared so the gateway's
// verifier root and config store publish through the same tested implementation
// the KEK does, rather than a hand-copied durability routine per site.
export {
  acquireExclusiveFileLock,
  durablePublishSync,
  ExclusiveFileLockTimeoutError,
  restrictSecretPath,
  syncDir,
  withExclusiveFileLock,
  type DurablePublishOptions,
  type ExclusiveFileLock,
  type PublishMode,
} from './durable-publish.js';
