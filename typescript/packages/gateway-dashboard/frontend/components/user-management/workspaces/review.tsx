// "Review before applying": the one dialog every change that could reduce
// someone's access goes through (a policy or guardrail edit, a workspace's
// own rules, a pause, an archive, an identity-provider binding, a policy
// file). The change is first sent as a dry run; if it needs no
// acknowledgement (it reduces nothing and is not a pause, an archive, a
// binding change or a policy file) it is applied at once, otherwise the
// reviewer reads what it does and applies it with the review's digest. A
// review that moved before the change committed (a digest that went stale
// while they read, or a change applied at once that now reduces access) is
// refreshed, and they are asked to check again.

import { useEffect, useId, useRef, useState } from 'react';
import type { RequestSpec } from '../../../../src/client.js';
import {
  CLAMP_DAYS,
  rechecksReview,
  reviewOfReply,
  reviewSections,
  type AccessReviewView,
  type ReviewedBody,
  type ReviewLine,
  type WorkspaceWords,
} from '../../../../src/user-management/workspaces.js';
import { HttpError, useGateway } from '../../gateway.js';
import { useRequiredUserManagement } from '../features.js';
import { Modal } from '../modal.js';

export interface ReviewedChange {
  /** The dry run: the change as it would be sent, with `?dryRun=true`. */
  readonly preview: (review: ReviewedBody) => RequestSpec;
  /** The change itself, carrying the digest the reviewer acknowledged. */
  readonly apply: (review: ReviewedBody) => RequestSpec;
  /** Offer to shorten keys a new lifetime would leave outside the rules. */
  readonly offerRemediation?: boolean;
  /** The Apply button's words ("Pause Acme", "Apply 4 changes"). */
  readonly applyLabel?: string;
  /** What the dialog says above the sections (a pause's question), from the review. */
  readonly intro?: (review: AccessReviewView) => string;
  readonly title?: string;
}

type Phase =
  | { readonly kind: 'checking' }
  | { readonly kind: 'reviewing'; readonly review: AccessReviewView; readonly refreshed: boolean }
  | { readonly kind: 'applying'; readonly review: AccessReviewView }
  | { readonly kind: 'refreshing' }
  | { readonly kind: 'refreshFailed'; readonly message: string };

function Section({ title, lines, empty }: { title: string; lines: readonly ReviewLine[]; empty?: string }) {
  if (lines.length === 0 && empty === undefined) return null;
  return (
    <section className="stack-tight" aria-label={title}>
      <h4 className="section-title">
        {title}
        {lines.length > 0 ? ` (${lines.length})` : ''}
      </h4>
      {lines.length === 0 ? (
        <p className="notice">{empty}</p>
      ) : (
        <ul>
          {lines.map((line, index) => (
            <li key={`${line.keyId ?? ''}${index}`}>{line.text}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Runs one reviewed change. It renders its dialog only when the review asks
 * for an acknowledgement; `onApplied` receives the reply of the change that
 * went through, and `onClose` a cancel or a failure the caller shows.
 */
export function ReviewFlow({ change, words, onApplied, onClose }: { change: ReviewedChange; words: WorkspaceWords; onApplied: (reply: unknown) => void; onClose: (error?: string) => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const id = useId();
  const [phase, setPhase] = useState<Phase>({ kind: 'checking' });
  const [remediate, setRemediate] = useState(false);
  const [clampDays, setClampDays] = useState<number>(7);
  const [error, setError] = useState('');
  const started = useRef(false);
  const previewRevision = useRef(0);
  const remediation = remediate ? { clampExpiryDays: clampDays } : undefined;

  async function check(options: { readonly refreshed: boolean; readonly remediation?: { readonly clampExpiryDays: number } }): Promise<void> {
    const revision = ++previewRevision.current;
    if (options.refreshed) setPhase({ kind: 'refreshing' });
    setError('');
    try {
      const reply = await um.withStepUp(() => request(change.preview(options.remediation === undefined ? {} : { remediation: options.remediation })));
      if (revision !== previewRevision.current) return;
      const review = reviewOfReply(reply);
      if (review === null) throw new Error('The gateway answered without a review.');
      if (!review.requiresAcknowledgment && !options.refreshed && phase.kind === 'checking') {
        // Nothing to acknowledge: apply straight away, without a dialog to read.
        let applied: unknown;
        try {
          applied = await um.withStepUp(() => request(change.apply(options.remediation === undefined ? {} : { remediation: options.remediation })));
        } catch (e) {
          if (!(e instanceof HttpError && rechecksReview(e.code))) throw e;
          await check({ ...options, refreshed: true });
          return;
        }
        onApplied(applied);
        return;
      }
      setPhase({ kind: 'reviewing', review, refreshed: options.refreshed });
    } catch (e) {
      if (revision !== previewRevision.current) return;
      const message = e instanceof Error ? e.message : String(e);
      if (options.refreshed) setPhase({ kind: 'refreshFailed', message });
      else if (phase.kind === 'checking') onClose(message);
      else setError(message);
    }
  }

  const refresh = () => check({ refreshed: true, ...(remediation === undefined ? {} : { remediation }) });

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void check({ refreshed: false });
  }, []);

  async function apply(review: AccessReviewView): Promise<void> {
    ++previewRevision.current;
    setPhase({ kind: 'applying', review });
    setError('');
    try {
      const reply = await um.withStepUp(() => request(change.apply({ acknowledge: review.digest, ...(remediation === undefined ? {} : { remediation }) })));
      onApplied(reply);
    } catch (e) {
      if (e instanceof HttpError && rechecksReview(e.code)) {
        await refresh();
        return;
      }
      setPhase({ kind: 'reviewing', review, refreshed: false });
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  if (phase.kind === 'checking') {
    return (
      <Modal title={change.title ?? 'Review before applying'} onClose={() => onClose()}>
        <p className="notice" role="status" aria-live="polite">
          Checking what this changes…
        </p>
      </Modal>
    );
  }
  if (phase.kind === 'refreshing' || phase.kind === 'refreshFailed') {
    return (
      <Modal
        title={change.title ?? 'Review before applying'}
        wide
        role="alertdialog"
        onClose={() => onClose()}
        footer={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => onClose()}>
              Cancel
            </button>
            {phase.kind === 'refreshFailed' && (
              <button type="button" className="btn btn-primary" onClick={() => void refresh()}>
                Retry review
              </button>
            )}
          </>
        }
      >
        {phase.kind === 'refreshing' ? (
          <p className="notice" role="status">Refreshing what this changes…</p>
        ) : (
          <p className="form-error" role="alert">Couldn’t refresh the review. {phase.message}</p>
        )}
      </Modal>
    );
  }
  const review = phase.review;
  const sections = reviewSections(review, words);
  const lifetimeFlagged = review.nonCompliant.some((entry) => Array.isArray(entry.extra['reasons']) && (entry.extra['reasons'] as unknown[]).includes('lifetime'));
  const pending = phase.kind === 'applying';
  return (
    <Modal
      title={change.title ?? 'Review before applying'}
      wide
      role="alertdialog"
      onClose={() => !pending && onClose()}
      footer={
        <>
          <button type="button" className="btn btn-secondary" disabled={pending} onClick={() => onClose()}>
            Cancel
          </button>
          <button type="button" className={sections.removesAccess ? 'btn btn-danger' : 'btn btn-primary'} disabled={pending} onClick={() => void apply(review)}>
            {pending ? 'Applying…' : change.applyLabel ?? 'Apply changes'}
          </button>
        </>
      }
    >
      <div className="stack" aria-live="polite">
        {phase.kind === 'reviewing' && phase.refreshed && (
          <p className="um-banner warn" role="status">
            Something changed since this review. We refreshed it — please check again.
          </p>
        )}
        {change.intro !== undefined && <p>{change.intro(review)}</p>}
        <Section title="What changes" lines={sections.changes} empty="Nothing in the settings changes." />
        <Section title="Providers turned off" lines={sections.providers} />
        <Section title="Keys that lose access" lines={sections.losing} />
        <Section title="Limits that go down" lines={sections.lowered} />
        <Section title={`Keys that won't meet the new ${words.limits}`} lines={sections.nonCompliant} />
        {change.offerRemediation === true && lifetimeFlagged && (
          <div className="stack-tight">
            <label className="choice">
              <input
                type="checkbox"
                checked={remediate}
                disabled={pending}
                onChange={(event) => {
                  setRemediate(event.target.checked);
                  void check({ refreshed: false, ...(event.target.checked ? { remediation: { clampExpiryDays: clampDays } } : {}) });
                }}
              />
              Shorten their expiry to fit — already-overdue keys get
              <select
                className="input input-narrow"
                aria-label="Days an overdue key keeps"
                value={clampDays}
                disabled={pending}
                onChange={(event) => {
                  const days = Number(event.target.value);
                  setClampDays(days);
                  if (remediate) void check({ refreshed: false, remediation: { clampExpiryDays: days } });
                }}
              >
                {CLAMP_DAYS.map((days) => (
                  <option key={days} value={days}>
                    {days} day{days === 1 ? '' : 's'}
                  </option>
                ))}
              </select>
            </label>
            <span className="field-hint">Otherwise they keep working and are listed as outside the {words.limits}.</span>
          </div>
        )}
        <Section title="Warnings" lines={sections.warnings} />
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <details className="disclosure">
          <summary>Details</summary>
          <p className="subtle mono" id={`${id}-digest`}>
            Review {sections.shortDigest}
          </p>
          <p className="field-hint">Applying sends this review's fingerprint; if anything it depends on changes first, the gateway refuses and the review is shown again.</p>
        </details>
      </div>
    </Modal>
  );
}
