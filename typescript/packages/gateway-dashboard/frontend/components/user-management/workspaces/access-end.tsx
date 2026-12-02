// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// When a person's role in a workspace ends: the choice an invite and a change
// share, and the dialog that changes an existing member's.

import { useId, useState } from 'react';
import { controlRequests, parseUser } from '../../../../src/user-management/shared.js';
import type { RoleAssignmentView, UserView } from '../../../../src/user-management/shared-dto.js';
import {
  accessEndChange,
  accessEndChosen,
  accessEndPlan,
  accessEndRequest,
  accessEndSentence,
  accessEndTitle,
  accessEndsInitial,
  assignmentsWithEnd,
  endedRolesCleared,
  endedRolesNotice,
  managesAssignment,
  type AccessEndsChoice,
} from '../../../../src/user-management/workspaces.js';
import { ErrorMessage } from '../../common.js';
import { useGateway } from '../../gateway.js';
import { CopyAsCurl } from '../copy-as-curl.js';
import { useRequiredUserManagement } from '../features.js';
import { Modal } from '../modal.js';
import { useAction } from '../use-loaded.js';

const ENDS: readonly (readonly [AccessEndsChoice, string])[] = [
  ['never', 'Never'],
  ['7d', 'In 7 days'],
  ['30d', 'In 30 days'],
  ['date', 'On a date'],
];

/**
 * When their access ends: never, in 7 or 30 days, or on a day. An invite's
 * role is all the access it gives; a change to one role of someone's names
 * that role (`legend`) and leaves what it does to their keys to its own
 * sentence, since another role may keep them (`keysHint` off).
 */
export function AccessEndsFieldset({
  ends,
  onEnds,
  date,
  onDate,
  legend = 'Their access ends',
  keysHint = true,
}: {
  ends: AccessEndsChoice;
  onEnds: (ends: AccessEndsChoice) => void;
  date: string;
  onDate: (date: string) => void;
  legend?: string;
  keysHint?: boolean;
}) {
  const id = useId();
  return (
    <fieldset className="field">
      <legend className="field-label">{legend}</legend>
      <div className="choice-list">
        {ENDS.map(([value, label]) => (
          <label className="choice" key={value}>
            <input type="radio" name={`${id}-ends`} checked={ends === value} onChange={() => onEnds(value)} />
            {label}
          </label>
        ))}
      </div>
      {ends === 'date' && <input className="input input-narrow" type="date" aria-label="Access ends on" value={date} onChange={(event) => onDate(event.target.value)} />}
      {keysHint && ends !== 'never' && <span className="field-hint">Their keys here can't outlive it: they are shortened to end with it.</span>}
    </fieldset>
  );
}

/**
 * Change when one of a person's roles ends, for a reader the gateway says may
 * (`accessEndOffer`). The dialog is the confirmation: it says what the new
 * end does to that role, and to their keys there, which another of their
 * roles may keep, and warns when the role ends sooner. The route replaces
 * everything the reader manages and has no revision, so Save reads the
 * person again and refuses when that role changed since this opened.
 * `names` names the workspaces of the roles that have ended, which saving
 * clears.
 */
export function AccessEndDialog({ user, assignment, place, names, onClose, onChanged }: { user: UserView; assignment: RoleAssignmentView; place: string; names: ReadonlyMap<string, string>; onClose: () => void; onChanged: () => void }) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const [initial] = useState(() => accessEndsInitial(assignment.expiresAt, Date.now()));
  const [choice, setChoice] = useState<AccessEndsChoice>(initial.choice);
  const [date, setDate] = useState(initial.date);
  const action = useAction();
  const now = Date.now();
  const chosen = accessEndChosen(choice, date, now, assignment.expiresAt);
  const change = chosen === null ? null : accessEndChange(assignment.expiresAt, chosen.expiresAt, now);
  const manages = (other: RoleAssignmentView) => managesAssignment(um.me, other);
  const cleared = endedRolesNotice(endedRolesCleared(user, assignmentsWithEnd(user, assignment.id, null, manages, now), manages, now), names);
  const seesEveryRole = um.canInstallWide('users.read');
  const spec = chosen === null ? null : accessEndRequest(user, assignment.id, chosen.expiresAt, { manages, seesEveryRole, now });
  function save(expiresAt: string | null) {
    void action
      .run(async () => {
        const fresh = parseUser(await request(controlRequests.user(user.id)));
        const plan = accessEndPlan(fresh, assignment.id, assignment.expiresAt, expiresAt, manages, Date.now());
        if ('problem' in plan) throw new Error(plan.problem);
        await request(controlRequests.setAssignments(user.id, plan.body));
      })
      .then((done) => {
        if (!done) return;
        onChanged();
        onClose();
      });
  }
  return (
    <Modal
      title={accessEndTitle(user, assignment, place)}
      onClose={() => {
        if (!action.pending) onClose();
      }}
      footer={
        <>
          <CopyAsCurl spec={spec} />
          <button type="button" className="btn btn-secondary" disabled={action.pending} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={chosen === null || change === 'same' || action.pending} onClick={() => chosen !== null && save(chosen.expiresAt)}>
            {action.pending ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <AccessEndsFieldset ends={choice} onEnds={setChoice} date={date} onDate={setDate} legend="The role ends" keysHint={false} />
      {choice === 'date' && date !== '' && chosen === null && <span className="form-error">Pick a day after today.</span>}
      {chosen !== null && change !== 'same' && (
        <p role="status" className={change === 'earlier' ? 'um-banner warn' : 'notice'}>
          {accessEndSentence(user, assignment, place, chosen.expiresAt, { now, seesEveryRole })}
        </p>
      )}
      {cleared !== null && <p className="notice">{cleared}</p>}
      <ErrorMessage error={action.error} />
    </Modal>
  );
}
