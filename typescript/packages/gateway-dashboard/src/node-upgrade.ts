import { stableGatewayVersion } from './client-kit.js';

/** The same reply crosses two boundaries. The gateway replaces the launcher's
 * one-use ticket with a separate grant bound to the signed-in session. */
type Impact = { added: number; changed: number; removed: number; conflicts: number };
export type NodeUpgradeCheck =
  | { state: 'current' | 'failed' }
  | { state: 'review' | 'blocked'; target: string; counts: Impact | null }
  | { state: 'unchanged' | 'adopts'; target: string; counts: Impact; ticket: string };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function newer(target: string, current: string): boolean {
  const installed = current.split('.').map(Number);
  for (const [i, part] of target.split('.').map(Number).entries()) {
    if (part !== installed[i]) return part > installed[i]!;
  }
  return false;
}

function readImpact(value: unknown): Impact | null {
  if (!record(value)) return null;
  const { added, changed, removed, conflicts } = value;
  return count(added) && count(changed) && count(removed) && count(conflicts)
    ? { added, changed, removed, conflicts } : null;
}

export function readUpgrade(reply: unknown, current: string): NodeUpgradeCheck {
  const failed = { state: 'failed' } as const;
  if (!record(reply) || !stableGatewayVersion(current)) return failed;
  const { state, target, ticket } = reply;
  if (state === 'current') return { state };
  if (!stableGatewayVersion(target) || !newer(target, current)) return failed;
  const counts = readImpact(reply['counts']);
  if (state === 'review' || state === 'blocked') return { state, target, counts };
  // The only actionable responses carry a UUID v4 from the local launcher or gateway.
  if (!counts || counts.conflicts !== 0 || typeof ticket !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(ticket)) return failed;
  if (state === 'adopts' || (state === 'unchanged' && Object.values(counts).every((n) => n === 0))) {
    return { state, target, counts, ticket };
  }
  return failed;
}
