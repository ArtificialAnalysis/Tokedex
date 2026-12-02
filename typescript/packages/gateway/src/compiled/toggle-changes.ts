import { GatewayError } from '@tokedex/engine';

export interface ToggleFlags {
  readonly enabled: boolean;
  readonly listed: boolean;
}

export interface TogglePatch {
  readonly enabled?: boolean;
  readonly listed?: boolean;
}

export interface ModelToggleChange extends TogglePatch {
  readonly kind: 'group' | 'modelGroup';
  readonly id: string;
  readonly expected: ToggleFlags;
}

export const MAX_MODEL_TOGGLE_CHANGES = 256;

/** Parse one atomic set of checkbox edits, including the flags the editor last read. */
export function narrowModelToggleChanges(body: unknown): readonly ModelToggleChange[] {
  const record = object(body);
  if (Object.keys(record).some((key) => key !== 'changes') || !Array.isArray(record['changes'])) {
    throw new GatewayError('BadRequest', 'body must contain a changes array');
  }
  if (record['changes'].length === 0 || record['changes'].length > MAX_MODEL_TOGGLE_CHANGES) {
    throw new GatewayError('BadRequest', `changes must hold 1 to ${MAX_MODEL_TOGGLE_CHANGES} toggle edits`);
  }
  const seen = new Set<string>();
  return record['changes'].map((value: unknown) => {
    const change = object(value);
    const { kind, id, enabled, listed } = change;
    if (Object.keys(change).some((key) => !['kind', 'id', 'enabled', 'listed', 'expected'].includes(key)) ||
      (kind !== 'group' && kind !== 'modelGroup') || typeof id !== 'string' || id.length === 0 || id.length > 512 ||
      (!Object.hasOwn(change, 'enabled') && !Object.hasOwn(change, 'listed')) ||
      (Object.hasOwn(change, 'enabled') && typeof enabled !== 'boolean') ||
      (Object.hasOwn(change, 'listed') && typeof listed !== 'boolean')) {
      throw new GatewayError('BadRequest', 'each toggle must name a kind and id and set enabled or listed to a boolean');
    }
    const expected = object(change['expected']);
    if (Object.keys(expected).some((key) => key !== 'enabled' && key !== 'listed') ||
      typeof expected['enabled'] !== 'boolean' || typeof expected['listed'] !== 'boolean') {
      throw new GatewayError('BadRequest', 'each toggle must include expected enabled and listed booleans');
    }
    const key = `${kind}\0${id}`;
    if (seen.has(key)) throw new GatewayError('BadRequest', `toggle target ${JSON.stringify(id.slice(0, 128))} is changed twice`);
    seen.add(key);
    return { kind, id, ...(typeof enabled === 'boolean' ? { enabled } : {}), ...(typeof listed === 'boolean' ? { listed } : {}),
      expected: { enabled: expected['enabled'], listed: expected['listed'] } };
  });
}

/** Reviewed Groups list themselves when enabled unless the patch explicitly says otherwise. */
export function applyReviewedToggle(current: ToggleFlags, patch: TogglePatch): ToggleFlags {
  const enabled = patch.enabled ?? current.enabled;
  if (!enabled && patch.listed === true) throw new GatewayError('BadRequest', 'a disabled Group cannot be listed');
  const listed = enabled ? (patch.listed ?? (patch.enabled === true ? true : current.listed)) : false;
  return { enabled, listed };
}

/** Compare only the visible flags; unrelated concurrent model edits may still be preserved. */
export function assertExpectedToggle(change: ModelToggleChange, current: ToggleFlags): void {
  if (current.enabled !== change.expected.enabled || current.listed !== change.expected.listed) {
    throw new GatewayError('Conflict', `${change.kind} ${JSON.stringify(change.id.slice(0, 128))} changed while you were editing; refresh Models before saving again`);
  }
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new GatewayError('BadRequest', 'toggle edits must be objects');
  return value as Record<string, unknown>;
}
