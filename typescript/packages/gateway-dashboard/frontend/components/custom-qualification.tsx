/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect, useRef, useState } from 'react';
import * as client from '../../src/client.js';
import { parseWorkspaceList, workspacesRequests } from '../../src/user-management/workspaces.js';
import { controlRequests, ratesInWords } from '../../src/user-management/shared.js';
import { passiveRead } from '../../src/client-kit.js';
import { HttpError, needsStepUp, useGateway, type GatewayContext } from './gateway.js';
import { ErrorMessage, Field, Loading } from './common.js';
import { FormDrawer, type useSubmission } from './model-form.js';
import { useUserManagement } from './user-management/features.js';
import { runChange } from './user-management/step-up.js';
import { useLoaded } from './user-management/use-loaded.js';
import { useWorkspaceScope } from './user-management/workspace-scope.js';

/** A synchronous POST is transport, not authority. Only fresh passive status settles approval. */
function useQualificationSubmission() {
  const { request } = useGateway();
  const um = useUserManagement();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const errorRef = useRef<HTMLDivElement>(null);
  const active = useRef<{ abort: AbortController; revision: string; previousRunId?: string; confirmed: boolean } | null>(null);
  useEffect(() => () => active.current?.abort.abort(), []);
  const submission: ReturnType<typeof useSubmission> = {
    pending, error, errorRef,
    clearError: () => { if (active.current === null) setError(''); },
    fail: setError,
    abandon: () => { active.current?.abort.abort(); active.current = null; },
    submit: async (build) => {
      if (active.current !== null) return;
      let spec: client.RequestSpec;
      try { spec = build(); } catch (cause) { setError(cause instanceof Error ? cause.message : 'Invalid qualification approval'); return; }
      const identity = JSON.parse(spec.body!) as { revision: string; previousRunId?: string };
      const attempt = { ...identity, abort: new AbortController(), confirmed: false };
      active.current = attempt;
      setPending(true);
      setError('');
      let refusedBeforeAcceptance = false;
      try { await runChange(um, async () => {
        // A fresh attempt after confirmation may itself lose transport, so
        // only the last completed refusal can prove no run was accepted.
        refusedBeforeAcceptance = false;
        try { return await request(spec, attempt.abort.signal); }
        catch (cause) { refusedBeforeAcceptance = needsStepUp(cause); throw cause; }
      }); }
      catch (cause) {
        if (active.current === attempt) {
          if (refusedBeforeAcceptance) {
            active.current = null;
            attempt.abort.abort();
            setPending(false);
            setError('Qualification was not started. Review and explicitly approve a fresh cap and consent.');
          } else if (!attempt.confirmed) setError(cause instanceof HttpError ? cause.message
            : 'Run outcome unknown. Waiting for authoritative status; no new run is approved. A missing accepted run is not evidence that retrying is safe.');
        }
      }
      // Even a successful or late POST cannot replace a newer passive read.
    },
  };
  return { submission, reconcile: (row: client.CustomModelRow) => {
    const attempt = active.current;
    if (attempt === null || (row.revision === attempt.revision && row.qualification?.runId === attempt.previousRunId)) return false;
    if (row.status === 'unknown') return false;
    attempt.confirmed = true;
    setError('');
    if (row.qualification?.status === 'testing') return false;
    active.current = null;
    attempt.abort.abort();
    setPending(false);
    return true;
  } };
}

export function CustomQualificationDrawer({ model, onClose, onSaved }: { model: client.CustomModelRow; onClose: () => void; onSaved: () => void }) {
  const { request } = useGateway();
  const um = useUserManagement();
  const { submission, reconcile } = useQualificationSubmission();
  const reconcileRef = useRef(reconcile);
  reconcileRef.current = reconcile;
  const workspaces = useLoaded(workspacesRequests.list('active'), parseWorkspaceList);
  const scope = useWorkspaceScope();
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | null>(null);
  const availableWorkspaces = workspaces.value ?? [];
  const defaultWorkspace = availableWorkspaces.find((workspace) => workspace.id === scope?.id)?.id
    ?? (availableWorkspaces.length === 1 ? availableWorkspaces[0]!.id : '');
  const workspaceId = availableWorkspaces.find((workspace) => workspace.id === (selectedWorkspace ?? defaultWorkspace))?.id ?? '';
  const [current, setCurrent] = useState(model);
  const [cancelError, setCancelError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [approval, setApproval] = useState<CustomQualificationApproval>({ revision: model.revision, previousRunId: model.qualification?.runId, capUsd: '', consent: false });
  useEffect(() => {
    const abort = new AbortController();
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try {
        const row = await readCustomQualification(request, model.publicModelId, abort.signal, model.provider);
        if (row === undefined) throw new client.ClientError('The custom model is no longer present.');
        if (!abort.signal.aborted) {
          setCurrent(row);
          if (reconcileRef.current(row)) onSaved();
          setStatusError('');
          setApproval((approved) => approved.revision === row.revision && approved.previousRunId === row.qualification?.runId ? approved
            : { revision: row.revision, previousRunId: row.qualification?.runId, capUsd: '', consent: false, changed: true });
        }
      } catch {
        if (!abort.signal.aborted) {
          setCurrent((previous) => ({ ...previous, status: 'unknown' }));
          setStatusError('Cannot refresh qualification status. Waiting for authoritative status; approval is blocked. No run is retried automatically.');
        }
      }
      finally { reading = false; }
    };
    void read();
    const timer = setInterval(() => { void read(); }, 1000);
    return () => { clearInterval(timer); abort.abort(); };
  }, [model.publicModelId, model.provider, request, refresh]);
  if (workspaces.value === null && workspaces.error === '' && current.qualification?.status !== 'testing') return <FormDrawer title="Qualify custom model" subtitle={current.publicModelId}
    submitLabel="Approve and qualify" submitDisabled submission={submission} onClose={onClose} onSubmit={() => undefined}>
    <Loading />
  </FormDrawer>;
  return <CustomQualificationForm current={current} approval={approval} onApproval={(capUsd, consent) => setApproval({ revision: current.revision, previousRunId: current.qualification?.runId, capUsd, consent })}
    submission={submission} workspaces={workspaces} workspaceId={workspaceId} onWorkspaceChange={setSelectedWorkspace} statusError={statusError} onClose={onClose} onSaved={() => {
      setRefresh((value) => value + 1);
      onSaved();
    }} cancelError={cancelError} onCancel={() => {
      void runChange(um, () => request(client.cancelCustomModelQualificationRequest(model.publicModelId, current.qualification!.runId!, model.provider)))
        .then(onSaved).catch((error: unknown) => setCancelError(error instanceof Error ? error.message : 'Cancellation failed'));
    }} />;
}

interface CustomQualificationApproval {
  readonly revision: string | undefined;
  readonly previousRunId: string | undefined;
  readonly capUsd: string;
  readonly consent: boolean;
  readonly changed?: true;
}

/** A status read never dispatches inference or approves a qualification run. */
export async function readCustomQualification(request: GatewayContext['request'], publicModelId: string, signal: AbortSignal, provider?: string): Promise<client.CustomModelRow | undefined> {
  const [raw, status] = await Promise.all([
    request(passiveRead(client.compiledCustomModelsRequest()), signal),
    request(passiveRead(controlRequests.catalogueCustomModels()), signal),
  ]);
  signal.throwIfAborted();
  return client.parseCustomModels(raw, status).find((value) => value.publicModelId === publicModelId && value.provider === provider);
}

export function qualificationStatusLabel(model: client.CustomModelRow): string {
  const labels: Record<client.CustomModelStatus, string> = { served: 'Enabled', disabled: 'Disabled', failed: 'Failed',
    pending: 'Pending', testing: 'Testing', requalification: 'Requalification required', unknown: 'Status unavailable' };
  return labels[model.status];
}

/** The approval form is controlled independently of asynchronous status reads. */
export function CustomQualificationForm({ current, approval, onApproval, submission, workspaces, workspaceId, onWorkspaceChange, onClose, onSaved, onCancel, cancelError, statusError = '' }: {
  readonly current: client.CustomModelRow;
  readonly approval: CustomQualificationApproval;
  readonly onApproval: (capUsd: string, consent: boolean) => void;
  readonly submission: ReturnType<typeof useSubmission>;
  readonly workspaces: { readonly value: readonly { readonly id: string; readonly name: string }[] | null; readonly error: string; readonly reload: () => void };
  readonly workspaceId: string;
  readonly onWorkspaceChange: (workspaceId: string) => void;
  readonly onClose: () => void;
  readonly onSaved: (response: unknown) => void;
  readonly onCancel: () => void;
  readonly cancelError: string;
  readonly statusError?: string;
}) {
  const sameApproval = approval.revision === current.revision && approval.previousRunId === current.qualification?.runId;
  const capUsd = sameApproval ? approval.capUsd : '';
  const consent = sameApproval && approval.consent;
  const testing = current.qualification?.status === 'testing';
  const failure = current.qualification?.failure;
  const failures: Record<NonNullable<NonNullable<client.CustomModelRow['qualification']>['failure']>, string> = {
    missing_credential: 'The required credential reference is unavailable. Configure it before approving another run.',
    upstream_auth: 'The upstream returned HTTP 401 or 403. Review the credential and upstream permissions.',
    upstream_not_found: 'The upstream returned HTTP 404. Review the endpoint and upstream model ID.',
    upstream_rate_limited: 'The upstream returned HTTP 429. No retry was attempted.',
    upstream_error: 'The upstream returned HTTP 5xx. No retry was attempted.',
    timeout: 'The qualification timed out. Calls already sent may still be billed.',
    protocol_mismatch: 'The endpoint did not satisfy the indicated native protocol check.',
    cap_exceeded: 'The declared-price four-call estimate or accounted cost exceeds the approved cap.',
    cancelled: 'The run was cancelled. Calls already sent may still be billed.', stale: 'The declaration or credential changed. Review the current revision before qualifying again.',
    incompatible: 'The endpoint did not pass the native checks or accounting confirmation. Check its API compatibility, declared price and gateway accounting before trying again.', interrupted: 'The gateway stopped before the run finished. Review the endpoint before starting a new run.' };
  return <FormDrawer title="Qualify custom model" subtitle={current.publicModelId} submitLabel="Approve and qualify"
    actions={testing && current.qualification?.runId && <button type="button" className="btn btn-danger" onClick={onCancel}>Cancel running qualification</button>}
    pendingLabel={testing ? 'Testing…' : 'Starting…'} submitDisabled={workspaceId === '' || testing || current.status === 'unknown' || statusError !== '' || current.qualificationUnavailableReason !== undefined || current.price === undefined || !consent || capUsd === ''} submission={submission} onClose={onClose} onSubmit={(form) => {
      void submission.submit(() => {
        if (!sameApproval) throw new client.ClientError('The declaration or previous run changed; review and approve a new run.');
        const spec = client.qualifyCustomModelRequest(current.publicModelId, { revision: approval.revision ?? '',
          ...(current.provider === undefined ? {} : { provider: current.provider }),
          ...(approval.previousRunId === undefined ? {} : { previousRunId: approval.previousRunId }),
          workspaceId: String(form.get('workspaceId') ?? ''), capUsd, consent });
        onApproval('', false);
        return spec;
      }, onSaved);
    }}>
    <p role="status">Qualification: {submission.pending && submission.error === '' ? testing ? 'Testing' : 'Starting…' : qualificationStatusLabel(current)}{testing || submission.pending ? ' — checking native history, stream and function round trip' : ''}</p>
    <ErrorMessage error={statusError} />
    {!submission.pending && current.status === 'served' && <p className="notice">Passed. This exact revision is enabled. Workspace and API-key restrictions still apply.</p>}
    {!submission.pending && current.qualification?.status === 'failed' && <p className="notice" role="status">{failure === undefined ? 'The run failed. The endpoint remains unavailable.' : <>{failure}{current.qualification.failedCheck === undefined ? '' : ` · ${current.qualification.failedCheck}`}: {failures[failure]}</>}</p>}
    {current.qualificationUnavailableReason && <p className="notice">Qualification unavailable: new runs are disabled. {current.qualificationUnavailableReason}</p>}
    {(!sameApproval || approval.changed) && <p className="notice">The declaration or previous run changed. The old approval is cleared; review this endpoint and explicitly approve a new run.</p>}
    <p className="notice">{current.qualificationEstimateUsd === undefined ? 'Expected declared-price cost is unavailable until an endpoint price is saved.' : `Expected declared-price cost: up to USD ${current.qualificationEstimateUsd} (conservative four-call estimate).`}</p>
    <fieldset disabled={testing || submission.pending}><legend>This run's total cap in USD</legend><div className="qualification-cap-choices">
      <label><input type="radio" name="capChoice" value="0.10" checked={capUsd === '0.10'} onChange={() => onApproval('0.10', consent)} /> USD 0.10</label>
      <label><input type="radio" name="capChoice" value="custom" checked={capUsd !== '0.10'} onChange={() => onApproval('', consent)} /> Custom</label>
    </div></fieldset>
    <Field label="Custom cap in USD" hint="More than USD 0, at most USD 0.10, with at most 9 decimal places. No automatic retry."><input className="input" aria-label="Custom cap in USD" name="capUsd" inputMode="decimal" value={capUsd} onChange={(event) => onApproval(event.target.value, consent)} required disabled={testing || submission.pending} /></Field>
    <p className="mono">{current.origin} · {current.upstreamModelId} · {current.protocol}</p>
    <p>Revision: {current.revision}. Endpoint price: {current.price === undefined ? 'not set' : 'free' in current.price ? 'explicitly free' : ratesInWords(current.price)}.</p>
    <p>At most 4 native calls, up to 128 output tokens each: history, streaming and a function-tool round trip. No retries or fallback. The temporary key can call only this model, expires within 5 minutes (or sooner if your session expires), and has a total budget equal to your entered cap. It is revoked after the run.</p>
    <p className="notice">The gateway checks the four-call estimate against your total cap before dispatch. Its budget accounting is not a guarantee of the vendor invoice; incorrect declared prices or vendor billing can differ. Missing or uncertain accounting refuses enable.</p>
    <ErrorMessage error={workspaces.error} retry={workspaces.reload} />
    <Field label="Workspace charged for this run" {...(workspaceId === '' ? { hint: 'Choose one workspace to charge for this run before approving. All workspaces cannot be charged.' } : {})}><select className="input" name="workspaceId" value={workspaceId} onChange={(event) => onWorkspaceChange(event.target.value)} required disabled={testing || submission.pending}>
      <option value="">Choose a workspace</option>{(workspaces.value ?? []).map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
    </select></Field>
    <label className="field"><span><input type="checkbox" name="consent" checked={consent} onChange={(event) => onApproval(capUsd, event.target.checked)} required disabled={testing || submission.pending} /> I approve this four-call run up to the entered cap and enabling only this exact revision after every check and accounting confirmation passes.</span></label>
    {current.price === undefined && <p className="notice">Save an endpoint price or explicit free before testing.</p>}
    <ErrorMessage error={cancelError} />
  </FormDrawer>;
}
