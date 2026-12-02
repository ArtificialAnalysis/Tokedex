import { deriveKeyDisplayStatus } from '../../../src/user-management/shared.js';
import type { KeyView } from '../../../src/user-management/shared-dto.js';

/**
 * A key's one status, by the precedence `deriveKeyDisplayStatus` defines. The
 * words carry the state and the title the absolute date, so the colour is
 * never the only signal.
 */
export function KeyStatusChip({ keyView, suspended = false, now = Date.now() }: { keyView: KeyView; suspended?: boolean; now?: number }) {
  const display = deriveKeyDisplayStatus(keyView, now, { suspended });
  return (
    <span className={`chip chip-${display.tone}`} title={display.detail} aria-label={`${display.label}: ${display.detail}`}>
      {display.label}
    </span>
  );
}
