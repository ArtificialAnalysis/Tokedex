import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  budgetAdjective,
  budgetMeter,
  controlRequests,
  effectiveLimitProvenance,
  formatLocal,
  formatUsd,
  formatUtc,
  parsePricing,
  parseSubjectLimits,
  primaryBudget,
  unpricedRows,
  type SpendSubject,
} from '../../../src/user-management/shared.js';
import type { PricingRowView, SubjectLimitsView } from '../../../src/user-management/shared-dto.js';
import { useGateway } from '../gateway.js';
import { useUserManagement } from './features.js';

/** The fill of a meter, clamped to 0–100%. Its width is data, set through the CSSOM so no style attribute reaches the markup. */
export function MeterFill({ percent, tone }: { percent: number; tone: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    ref.current?.style.setProperty('width', `${Math.max(0, Math.min(100, percent))}%`);
  }, [percent]);
  return <span ref={ref} className={`meter-fill ${tone === 'ok' ? '' : tone}`} />;
}

/**
 * How much of a budget is spent, as a meter a screen reader can read, with
 * where the limit comes from when a parent budget is tighter, when it resets
 * (in UTC, as budgets count, and locally), and a warning while unpriced
 * models would be refused under it.
 */
export function BudgetMeter({ subject, subjectKind, setBudgetHref }: {
  subject: SpendSubject;
  subjectKind: 'key' | 'user' | 'workspace' | 'org';
  /** Where its budget is set, for a reader who may set it: said beside "No budget applies". */
  setBudgetHref?: string;
}) {
  const { request } = useGateway();
  const [limits, setLimits] = useState<SubjectLimitsView | null>(null);
  const [error, setError] = useState('');
  const subjectId = Object.values(subject)[0] ?? '';
  useEffect(() => {
    const abort = new AbortController();
    setLimits(null);
    setError('');
    request(controlRequests.spendSubject(subject), abort.signal).then(
      (json) => setLimits(parseSubjectLimits(json)),
      (e: unknown) => !abort.signal.aborted && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => abort.abort();
  }, [request, subjectId]);
  if (error) return <p className="form-error">{error}</p>;
  if (limits === null) return <p className="notice">Loading the budget…</p>;
  const budget = primaryBudget(limits, subjectKind);
  const provenance = effectiveLimitProvenance(limits, subjectKind);
  const meter = budget === null ? null : budgetMeter(budget.spent, budget.limit, budget.window);
  return (
    <div className="meter">
      {budget === null ? (
        <p className="notice">
          No budget applies. Spent this month: {formatUsd(limits.spend.month?.amount ?? null)}.
          {setBudgetHref !== undefined && (
            <>
              {' '}
              <Link className="link-button" href={setBudgetHref}>
                Set a budget
              </Link>
            </>
          )}
        </p>
      ) : meter === null ? (
        <p className="notice">A {budgetAdjective(budget.window)} budget applies; its amounts are hidden from you.{budget.exceeded ? ' Limit reached.' : ''}</p>
      ) : (
        <>
          <span className="meter-text" id={`meter-${subjectId}`}>
            {meter.text}
            {budget.exceeded ? ' · limit reached' : ''}
          </span>
          <span className="meter-track" role="meter" aria-labelledby={`meter-${subjectId}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={meter.percent} aria-valuetext={meter.text}>
            <MeterFill percent={meter.percent} tone={meter.tone} />
          </span>
          {budget.resetsAt !== null && budget.window !== 'total' && (
            <span className="meter-sub">
              Resets {formatUtc(budget.resetsAt)} ({formatLocal(budget.resetsAt)})
            </span>
          )}
        </>
      )}
      {provenance !== null && <span className="meter-sub">{provenance}</span>}
      {limits.rateLimits.length > 0 && <span className="meter-sub">Rate limit: {limits.rateLimits[0]?.perMinute} requests a minute</span>}
      {budget !== null && <UnpricedModelsWarning />}
    </div>
  );
}

/**
 * A warning, for a reader of prices, while any model has no price: under a
 * budget its calls are refused, so it says which to mark as free or price.
 */
export function UnpricedModelsWarning() {
  const { request } = useGateway();
  const um = useUserManagement();
  const reads = um?.can('pricing.read') === true;
  const [unpriced, setUnpriced] = useState<readonly PricingRowView[]>([]);
  useEffect(() => {
    if (!reads) return;
    const abort = new AbortController();
    request(controlRequests.pricing(), abort.signal).then(
      (json) => setUnpriced(unpricedRows(parsePricing(json))),
      () => undefined,
    );
    return () => abort.abort();
  }, [request, reads]);
  if (unpriced.length === 0) return null;
  return (
    <p className="um-banner warn" role="status">
      {unpriced.length} model{unpriced.length === 1 ? ' has' : 's have'} no price, so calls to {unpriced.length === 1 ? 'it are' : 'them are'} refused while a budget applies.
      <Link className="link-button" href={`/pricing/?deployment=${encodeURIComponent(unpriced[0]!.deploymentId)}&action=free`}>
        Mark as free
      </Link>
      <Link className="link-button" href={`/pricing/?deployment=${encodeURIComponent(unpriced[0]!.deploymentId)}&action=price`}>
        Set price
      </Link>
    </p>
  );
}
