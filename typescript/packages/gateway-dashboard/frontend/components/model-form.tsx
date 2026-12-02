/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type * as client from '../../src/client.js';
import { useGateway } from './gateway.js';
import { Drawer } from './common.js';
import { useUserManagement } from './user-management/features.js';
import { runChange } from './user-management/step-up.js';

/** One drawer submission: pending, its error, and abandonment on close. */
export function useSubmission(stepUp = false) {
  const { request } = useGateway();
  const um = useUserManagement();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const current = useRef<AbortController | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => () => current.current?.abort(), []);
  async function submit(
    build: () => client.RequestSpec,
    onSaved: (response: unknown) => void,
  ) {
    if (current.current) return;
    const abort = new AbortController();
    current.current = abort;
    setPending(true);
    setError('');
    try {
      const spec = build();
      const send = () => request(spec, abort.signal);
      const response = await (stepUp ? runChange(um, send) : send());
      abort.signal.throwIfAborted();
      onSaved(response);
    } catch (e) {
      if (!abort.signal.aborted) {
        setError(e instanceof Error ? e.message : String(e));
        requestAnimationFrame(() => errorRef.current?.focus());
      }
    } finally {
      if (current.current === abort) current.current = null;
      if (!abort.signal.aborted) setPending(false);
    }
  }
  const abandon = () => {
    current.current?.abort();
    current.current = null;
  };
  const fail = (message: string) => {
    setError(message);
    requestAnimationFrame(() => errorRef.current?.focus());
  };
  return {
    error,
    pending,
    submit,
    fail,
    abandon,
    errorRef,
    clearError: () => setError(''),
  };
}

export function FormDrawer({
  title,
  subtitle,
  submitLabel,
  submission,
  onClose,
  onSubmit,
  wide,
  actions,
  pendingLabel = 'Saving…',
  submitDisabled = false,
  children,
}: {
  title: string;
  subtitle: string;
  submitLabel: string;
  pendingLabel?: string;
  submitDisabled?: boolean;
  submission: ReturnType<typeof useSubmission>;
  onClose: () => void;
  onSubmit: (form: FormData) => void;
  wide?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const close = () => {
    submission.abandon();
    onClose();
  };
  return (
    <Drawer
      title={title}
      subtitle={subtitle}
      onClose={close}
      {...(wide === undefined ? {} : { wide })}
      footer={
        <>
          {actions}
          <button
            className="btn btn-ghost"
            disabled={submission.pending}
            onClick={close}
          >
            Cancel
          </button>
          <button
            className="btn btn-primary"
            form="compiled-form"
            disabled={submission.pending || submitDisabled}
            type="submit"
          >
            {submission.pending ? pendingLabel : submitLabel}
          </button>
        </>
      }
    >
      <form
        id="compiled-form"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          onSubmit(new FormData(event.currentTarget));
        }}
        onChange={submission.clearError}
        className="drawer-form"
      >
        <div
          ref={submission.errorRef}
          tabIndex={-1}
          hidden={!submission.error}
          className="drawer-form-error"
          role="alert"
        >
          <strong>{title} couldn’t be completed</strong>
          {submission.error}
        </div>
        <fieldset disabled={submission.pending} className="contents">
          {children}
        </fieldset>
      </form>
    </Drawer>
  );
}
