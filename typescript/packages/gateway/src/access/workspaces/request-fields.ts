import { invalid, isRecord, onlyFields } from '../contract/index.js';
import { type Remediation, CLAMP_CHOICES } from './review.js';
import type { BudgetSetting } from './document.js';
import { parseMoneyCap } from './model.js';

export function acknowledgeOf(body: Record<string, unknown>): string | undefined {
  const value = body['acknowledge'];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value)) throw invalid('acknowledge', 'acknowledge is the review\'s digest (sha256:…)');
  return value;
}

export function remediationOf(body: Record<string, unknown>): Remediation | null {
  const raw = body['remediation'];
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) throw invalid('remediation', 'remediation is { clampExpiryDays: 1 | 7 | 30 }');
  onlyFields(raw, ['clampExpiryDays'], 'remediation');
  const days = raw['clampExpiryDays'];
  if (!(CLAMP_CHOICES as readonly unknown[]).includes(days)) throw invalid('remediation.clampExpiryDays', 'clampExpiryDays is 1, 7 or 30');
  return { clampExpiryDays: days as Remediation['clampExpiryDays'] };
}

export function budgetOf(body: Record<string, unknown>, field: string, current: BudgetSetting | null): BudgetSetting | null {
  if (body[field] === undefined) return current;
  if (body[field] === null) return null;
  return parseMoneyCap(body[field], field);
}
