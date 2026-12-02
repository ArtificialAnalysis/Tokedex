// Where an alert links to in the dashboard: the spend it is about, for a
// reader who may open that Spend tab, and otherwise the nearest page they may.
//
// The Spend tab is addressed by workspace (`ws`, or `org` for the whole
// gateway) and by calendar month, and drills into one key with
// `by=model&spendKey=`. A month outside the twelve it offers falls back to the
// current one, and a reader without the tab is sent to the workspace's
// overview, both silently, so the link is built by the tab's own rules: a
// workspace's Spend tab needs `spend.read` over the workspace, the org's
// `spend.read` install-wide. A developer, who may read their own key's spend
// but not the workspace's, is sent to the key's drawer instead.
//
// The month is the one the alert's period was in when it was seen: a crossing
// recorded after its window ended (a settle-up pass) still links to the month
// that window ended in, not the one it was noticed in. A lifetime budget has
// no period, so it links to the month it was seen.
//
// Paths are relative; an email or a Slack message carries them absolute only
// when the gateway knows its public URL (`TOKEDEX_PUBLIC_URL`).

import type { SpendAlert } from '@tokedex/ports';
import { readerCan, type AlertReader } from './visibility.js';

export interface AlertLinks {
  /** The Spend tab, filtered to what the alert is about; null when the reader may not open it. */
  readonly spend: string | null;
  /** Where to go instead: the workspace, or the key's drawer. Null when `spend` is set. */
  readonly fallback: string | null;
}

/** `YYYY-MM` of the instant the alert's period was last in: when it was seen, or its window's last millisecond. */
export function alertMonth(alert: Pick<SpendAlert, 'observedAt' | 'windowEnd'>): string {
  const at = alert.windowEnd === null ? alert.observedAt : Math.min(alert.observedAt, alert.windowEnd - 1);
  return new Date(at).toISOString().slice(0, 7);
}

/** A dashboard page in a workspace (`ws`), or across every workspace (`all`), as the sidebar's selector names it. */
function path(page: '/spend/' | '/api-keys/' | '/settings/' | '/members/', query: Readonly<Record<string, string>>): string {
  return `${page}?${new URLSearchParams(query).toString()}`;
}

export function alertLinks(alert: Pick<SpendAlert, 'scope' | 'subject' | 'observedAt' | 'windowEnd'>, reader: AlertReader): AlertLinks {
  const month = alertMonth(alert);
  const { scope } = alert;
  if (scope.kind === 'workspace') {
    return readerCan(reader, 'spend.read', { workspaceId: scope.id })
      ? { spend: path('/spend/', { ws: scope.id, month }), fallback: null }
      : { spend: null, fallback: path('/settings/', { ws: scope.id }) };
  }
  if (scope.kind === 'key') {
    // The key's workspace when it was seen; a key in none is read across every workspace.
    const workspaceId = alert.subject.workspaceId;
    const ws = workspaceId ?? 'all';
    if (readerCan(reader, 'spend.read', workspaceId === null ? {} : { workspaceId })) {
      return { spend: path('/spend/', { ws, month, by: 'model', spendKey: scope.id }), fallback: null };
    }
    return { spend: null, fallback: path('/api-keys/', { ...(workspaceId === null ? {} : { ws }), key: scope.id, type: 'inference' }) };
  }
  if ((scope.kind === 'member' || scope.kind === 'user') && alert.subject.keyOwnerUserId !== null) {
    const workspaceId = scope.kind === 'member' ? alert.subject.workspaceId : null;
    const person = { workspaceId, userId: alert.subject.keyOwnerUserId };
    // A reader of the workspace's (or the org's) spend reads it by person.
    if (readerCan(reader, 'spend.read', workspaceId === null ? {} : { workspaceId })) {
      return { spend: path('/spend/', { ws: workspaceId ?? 'all', month, by: 'person' }), fallback: null };
    }
    // A reader of only their own spend there (a developer, about their own budget) reads the workspace's Spend, which shows theirs.
    if (workspaceId !== null && readerCan(reader, 'spend.read', person)) return { spend: path('/spend/', { ws: workspaceId, month }), fallback: null };
    // Else the person on Members, with their budgets, for a reader of people; no link for anyone else.
    return readerCan(reader, 'users.read', person)
      ? { spend: null, fallback: path('/members/', { ...(workspaceId === null ? {} : { ws: workspaceId }), user: alert.subject.keyOwnerUserId, userTab: 'budget' }) }
      : { spend: null, fallback: null };
  }
  if (scope.kind === 'model') {
    // The model's spend, in its workspace or across every workspace, read by model.
    const workspaceId = alert.subject.workspaceId;
    if (readerCan(reader, 'spend.read', workspaceId === null ? {} : { workspaceId })) {
      return { spend: path('/spend/', { ws: workspaceId ?? 'all', month, by: 'model' }), fallback: null };
    }
    return { spend: null, fallback: workspaceId === null ? '/workspaces/' : path('/settings/', { ws: workspaceId }) };
  }
  return readerCan(reader, 'spend.read', {})
    ? { spend: path('/spend/', { ws: 'all', month }), fallback: null }
    : { spend: null, fallback: '/workspaces/' };
}

/** A dashboard path made absolute under the public URL; null without one, or for anything not a path on it. */
export function absoluteLink(publicOrigin: string | null, relative: string | null): string | null {
  if (publicOrigin === null || relative === null || !relative.startsWith('/') || relative.startsWith('//')) return null;
  const url = new URL(relative, publicOrigin);
  return url.origin === publicOrigin ? url.href : null;
}
