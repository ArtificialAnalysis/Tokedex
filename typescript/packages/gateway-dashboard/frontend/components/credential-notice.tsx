// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

import * as client from '../../src/client.js';
import { Icon } from './nav-icon.js';
import { Tip } from './tip.js';

/**
 * A credential's warning, in the gateway's words, behind a warning icon: a key
 * ignored beside a workload identity principal, or a credential the gateway
 * cannot use. Nothing for a credential with no warning.
 */
export function CredentialNotice({ binding }: { binding: client.KeyView }) {
  const notice = client.credentialNotice(binding);
  if (notice === null) return null;
  return (
    <Tip inline id={`provider-notice-${binding.name.replace(/[^A-Za-z0-9_-]/gu, '-')}`} label={notice.tone === 'warn' ? 'Warning' : 'Problem'}
      toggle={<Icon name="warning" className={`tip-icon-${notice.tone}`} />}>
      {notice.text}
    </Tip>
  );
}
