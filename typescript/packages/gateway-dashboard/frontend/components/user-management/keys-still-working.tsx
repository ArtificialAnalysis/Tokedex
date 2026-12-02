// What a sign-out or a new password leaves running: it ends a person's sessions
// and access tokens, but not the keys whose secret they hold, which apps may be
// using. Someone recovering an account has to look at those themselves.

import Link from 'next/link';
import { controlRequests, keysStillWorkingHref, keysStillWorkingText, parseKeyList, type KeyListFilters } from '../../../src/user-management/shared.js';
import { useRequiredUserManagement } from './features.js';
import { useLoaded } from './use-loaded.js';

/** Says nothing while it loads, when no key is left, or to a reader who may not read the keys. */
export function KeysStillWorking({ holder, self }: { holder: string; self: boolean }) {
  const um = useRequiredUserManagement();
  const filters: KeyListFilters = { heldBy: holder, status: 'active', limit: 200 };
  const inference = useLoaded(controlRequests.keys('inference', filters), parseKeyList);
  const admin = useLoaded(um.can('management_keys.read') ? controlRequests.keys('management', filters) : null, parseKeyList);
  const keys = [...(inference.value?.data ?? []), ...(admin.value?.data ?? [])];
  const text = keysStillWorkingText(keys, self, inference.value?.next != null || admin.value?.next != null);
  if (text === null) return null;
  return (
    <span className="notice" role="status">
      {text}{' '}
      <Link className="doc-link" href={keysStillWorkingHref(keys, holder, self)}>
        Review {self ? 'your' : 'their'} keys
      </Link>
    </span>
  );
}
