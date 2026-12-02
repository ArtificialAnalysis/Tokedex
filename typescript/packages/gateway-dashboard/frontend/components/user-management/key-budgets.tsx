// A key's budgets in its drawer: the meter, and for whoever writes them as
// the install (an org Owner or Admin, the master key, an admin key granted it)
// its own budgets, set, changed, reset or removed.

import { useEffect, useId, useState } from 'react';
import type { RequestSpec } from '../../../src/client.js';
import {
  ADJUSTMENT_REASONS,
  KEY_BUDGETS_INTRO,
  KEY_BUDGET_TRIED_AFTER_END,
  budgetAdjective,
  controlRequests,
  formatUsd,
  freeBudgetWindows,
  keyBudgetCredit,
  keyBudgetRaiseNote,
  keyBudgetRemoveText,
  keyBudgetReplaces,
  keyBudgetReset,
  keyBudgetResetText,
  keyBudgetText,
  keyBudgetWindowEnded,
  keyBudgetWindowEndedText,
  keyBudgetWindowHint,
  keyDrawerActions,
  newIdempotencyKey,
  ownKeyBudgets,
  parseBudgetList,
} from '../../../src/user-management/shared.js';
import type { AdjustmentReason, BudgetView, BudgetWindow, KeyView } from '../../../src/user-management/shared-dto.js';
import { ErrorMessage } from '../common.js';
import { useGateway } from '../gateway.js';
import { AddBudgetForm, BudgetLimitControls } from './budget-controls.js';
import { BudgetMeter } from './budget-meter.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CopyAsCurl } from './copy-as-curl.js';
import { useRequiredUserManagement } from './features.js';
import { Modal } from './modal.js';
import { useAction, useLoaded } from './use-loaded.js';

/**
 * The Budget tab: the meter for everyone who may read the key, and the key's
 * own budgets for whoever writes them (`keyDrawerActions(...).budget`).
 * Each write re-reads both, refused or not (a refusal may mean someone else
 * changed them), since the meter is remounted on every one.
 */
export function KeyBudgets({ keyView }: { keyView: KeyView }) {
  const um = useRequiredUserManagement();
  const [revision, setRevision] = useState(0);
  const meter = <BudgetMeter key={revision} subject={{ keyId: keyView.id }} subjectKind="key" />;
  if (!keyDrawerActions(um.me, keyView).budget) return meter;
  return (
    <>
      {meter}
      <OwnKeyBudgets keyView={keyView} revision={revision} onChanged={() => setRevision((value) => value + 1)} />
    </>
  );
}

/**
 * The key's own budgets, read before anything is offered: a list that could
 * not be read offers no create, which could only collide with a budget it did
 * not show.
 */
function OwnKeyBudgets({ keyView, revision, onChanged }: { keyView: KeyView; revision: number; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const action = useAction();
  const loaded = useLoaded(controlRequests.budgets({ kind: 'key', id: keyView.id }), (json) => ownKeyBudgets(parseBudgetList(json), keyView.id), `${keyView.id}#${revision}`);
  const [resetting, setResetting] = useState<BudgetView | null>(null);
  const [removing, setRemoving] = useState<BudgetView | null>(null);
  /** One write, after which the list and the meter re-read; true when it went through. */
  async function write(spec: RequestSpec): Promise<boolean> {
    const done = await action.run(() => request(spec));
    onChanged();
    return done;
  }
  return (
    <div className="stack-tight">
      <h4 className="section-title">Its own budgets</h4>
      <span className="field-hint">{KEY_BUDGETS_INTRO}</span>
      {loaded.error ? (
        <ErrorMessage error={loaded.error} retry={loaded.reload} />
      ) : loaded.value === null ? (
        <p className="notice">Loading its budgets…</p>
      ) : (
        <>
          {loaded.value.map((budget) => (
            <KeyBudgetRow key={budget.id} budget={budget} pending={action.pending} write={write} onReset={() => setResetting(budget)} onRemove={() => setRemoving(budget)} />
          ))}
          <AddKeyBudget keyId={keyView.id} free={freeBudgetWindows(loaded.value)} pending={action.pending} write={write} />
        </>
      )}
      <ErrorMessage error={action.error} />
      {resetting !== null && (
        <KeyBudgetResetDialog
          budget={resetting}
          onClose={() => setResetting(null)}
          onAnswered={(done) => {
            if (done) setResetting(null);
            onChanged();
          }}
          onExpired={onChanged}
        />
      )}
      {removing !== null && removing.limit !== null && (
        <ConfirmDialog
          title={`Remove this key's ${formatUsd(removing.limit.amount)} ${budgetAdjective(removing.window)} budget?`}
          body={
            <>
              <p>{keyBudgetRemoveText(removing)}</p>
              <CopyAsCurl spec={controlRequests.deleteBudget(removing.id)} />
            </>
          }
          confirmLabel="Remove budget"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            // A refusal keeps the dialog open with its reason.
            try {
              await um.withStepUp(() => request(controlRequests.deleteBudget(removing.id)));
            } finally {
              onChanged();
            }
          }}
        />
      )}
    </div>
  );
}

/** One of the key's own budgets: what it is, and its change, reset and removal. */
function KeyBudgetRow({ budget, pending, write, onReset, onRemove }: { budget: BudgetView; pending: boolean; write: (spec: RequestSpec) => Promise<boolean>; onReset: () => void; onRemove: () => void }) {
  if (budget.limit === null) {
    return (
      <p className="notice">
        {keyBudgetText(budget)}. Its amount is hidden from you.
      </p>
    );
  }
  const credit = keyBudgetCredit(budget);
  const state = budget.progress?.state ?? 'ok';
  return (
    <div className="stack-tight" role="group" aria-label={`The ${budgetAdjective(budget.window)} budget`}>
      <div className="row-between">
        <span>{keyBudgetText(budget)}</span>
        <span className="row">
          <span className="chip chip-neutral">{budget.overridesDefaults ? 'Replaces the per-key default' : 'Beside the per-key default'}</span>
          {budget.unknownPrice === 'allow' && <span className="chip chip-neutral">Lets unpriced models through</span>}
          {state !== 'ok' && <span className="chip chip-warn">{state === 'exceeded' ? 'limit reached' : 'nearly spent'}</span>}
        </span>
      </div>
      <BudgetLimitControls
        budget={budget}
        current={budget.limit.amount}
        pending={pending}
        write={write}
        note={(next) => keyBudgetRaiseNote(budget, next)}
        actions={
          credit !== null && (
            <button type="button" className="link-button" disabled={pending} onClick={onReset}>
              Reset spend
            </button>
          )
        }
        onRemove={onRemove}
      />
    </div>
  );
}

/** A budget in a window the key has none in. */
function AddKeyBudget({ keyId, free, pending, write }: { keyId: string; free: readonly BudgetWindow[]; pending: boolean; write: (spec: RequestSpec) => Promise<boolean> }) {
  return <AddBudgetForm target={{ kind: 'key', id: keyId }} free={free} pending={pending} write={write} hint={(window) => `${keyBudgetWindowHint(window)} ${keyBudgetReplaces(window)}`} />;
}

/** The longest a timer waits: a month's window outlasts it, so the dialog wakes, finds it running, and waits again. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Reset spend: a credit of everything the budget has counted in its window,
 * with a reason, for that window alone (`keyBudgetReset`). One
 * `Idempotency-Key` for the dialog, so a click retried after a lost answer
 * applies once, and Copy as curl replays the same; the gateway replays only
 * the same amount and reason, so the reason is kept from the first try on.
 * Once that window ends, what the dialog would give back is out of date: it
 * offers nothing more, and `onExpired` has the list read again. After a try
 * it still lets the same request go again, which the gateway answers as the
 * first was if that went through, and otherwise refuses, giving back
 * nothing in a window that has ended. `onAnswered` hears each answer,
 * refused or not.
 */
function KeyBudgetResetDialog({ budget, onClose, onAnswered, onExpired }: { budget: BudgetView; onClose: () => void; onAnswered: (done: boolean) => void; onExpired: () => void }) {
  const id = useId();
  const { request } = useGateway();
  const action = useAction();
  const [reason, setReason] = useState<AdjustmentReason>('grant');
  const [tried, setTried] = useState(false);
  const [idempotencyKey] = useState(() => newIdempotencyKey());
  const [now, setNow] = useState(() => Date.now());
  const ended = keyBudgetWindowEnded(budget, now);
  const endsAt = Date.parse(budget.progress?.resetsAt ?? '');
  useEffect(() => {
    if (ended || !Number.isFinite(endsAt)) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.max(0, endsAt - Date.now()), MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [ended, endsAt, now]);
  const expired = ended && !tried;
  useEffect(() => {
    if (expired) onExpired();
  }, [expired]);
  const spec = expired ? null : keyBudgetReset(budget, reason, idempotencyKey);
  return (
    <Modal
      title={`Reset this key's ${budgetAdjective(budget.window)} spend`}
      onClose={() => {
        if (!action.pending) onClose();
      }}
      footer={
        <>
          <CopyAsCurl spec={spec} />
          <button type="button" className="btn btn-secondary" disabled={action.pending} onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={action.pending || spec === null}
            onClick={() => {
              if (spec === null) return;
              // Checked again here, since a timer can wake late (a laptop asleep).
              if (!tried && keyBudgetWindowEnded(budget, Date.now())) {
                setNow(Date.now());
                return;
              }
              setTried(true);
              void action.run(() => request(spec)).then(onAnswered);
            }}
          >
            {action.pending ? 'Resetting…' : 'Reset spend'}
          </button>
        </>
      }
    >
      {expired ? (
        <p role="status" className="um-banner warn">
          {keyBudgetWindowEndedText(budget)}
        </p>
      ) : (
        <p className="notice">{keyBudgetResetText(budget)}</p>
      )}
      <fieldset className="field">
        <legend className="field-label">Why</legend>
        {ADJUSTMENT_REASONS.map(([value, label, hint]) => (
          <label className="option-row" key={value}>
            <input type="radio" name={`${id}-reason`} checked={reason === value} disabled={tried} onChange={() => setReason(value)} />
            <span>
              {label}
              <span className="field-hint">{hint}</span>
            </span>
          </label>
        ))}
        {tried && <span className="field-hint">{ended ? KEY_BUDGET_TRIED_AFTER_END : 'Kept as first sent, so trying again gives it back once.'}</span>}
      </fieldset>
      <ErrorMessage error={action.error} />
    </Modal>
  );
}
