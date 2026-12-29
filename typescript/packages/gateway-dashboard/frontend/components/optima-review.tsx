/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect, useState } from 'react';
import type { SpanDetail } from '../../src/observability-dto.js';
import type { CapturedTask } from './observability/optima-task.js';
import { TaskFields, reviewedTask, initialTask, taskError } from './observability/optima-fields.js';
import type { ModelGroupPreview } from '../../src/client.js';
import { Drawer, ErrorMessage } from './common.js';
import { useGateway } from './gateway.js';
import { sendToOptima, type OptimaPayload } from './optima-transfer.js';
import { useWorkspaceScope } from './user-management/workspace-scope.js';

export const MAX_OPTIMA_MODELS = 100;

/** The name is for local review only. An unknown release has its own anonymous slot. */
interface Choice {
  name: string;
  releaseSlug?: string | undefined;
  effort?: string;
}

export function routerChoice(member: ModelGroupPreview['members'][number]): Choice {
  const variant = member.rankingVariants.find((entry) => entry.variantId === member.rankingVariantId);
  return { name: member.displayName, releaseSlug: member.releaseSlug, ...(variant?.effort ? { effort: variant.effort } : {}) };
}

export function modelShortlist(choices: readonly Choice[], chosenEfforts: ReadonlySet<string>) {
  const seen = new Set<string>();
  return choices.flatMap((choice) => {
    const releaseSlug = choice.releaseSlug ?? null;
    if (releaseSlug !== null) {
      if (seen.has(releaseSlug)) return [];
      seen.add(releaseSlug);
    }
    // A router can automatically rank a model at its only measured variant.
    // It becomes a benchmark choice only when the user explicitly asks for it.
    const rankedEffort = releaseSlug === null ? undefined : choice.effort;
    const model = { releaseSlug, ...(releaseSlug && rankedEffort && chosenEfforts.has(releaseSlug) ? { effort: rankedEffort } : {}) };
    return [{ name: choice.name, rankedEffort, model }];
  });
}

type Review =
  | { source: 'models' | 'router'; choices: readonly Choice[] }
  | { source: 'observability'; tasks: readonly CapturedTask[]; span: SpanDetail };

export function OptimaAction(props: Review) {
  const [review, setReview] = useState<Review | null>(null);
  const count = 'choices' in props ? props.choices.length : props.tasks.length;
  const label = props.source === 'observability' ? 'Create benchmark in Optima'
    : `Compare in Optima${count ? ` (${count})` : ''}`;
  return <>
    <button type="button" className="btn btn-secondary" aria-haspopup="dialog"
      disabled={!count} onClick={() => setReview(props)}>{label}</button>
    {review && <OptimaReview review={review} close={() => setReview(null)} />}
  </>;
}

function OptimaReview({ review, close }: { review: Review; close: () => void }) {
  const { authSignal, ready } = useGateway();
  const workspace = useWorkspaceScope()?.id;
  const [owner, setOwner] = useState({ authSignal, workspace });
  // One opened before the page has read which workspace it shows belongs to that workspace.
  if (!owner.workspace && workspace) setOwner({ ...owner, workspace });
  const current = owner.authSignal === authSignal && (!owner.workspace || owner.workspace === workspace) && ready;
  useEffect(() => {
    if (!current || authSignal.aborted) return close();
    authSignal.addEventListener('abort', close);
    return () => authSignal.removeEventListener('abort', close);
  }, [authSignal, current, close]);
  const [draft, setDraft] = useState(() => initialTask('tasks' in review ? review.tasks : []));
  const [error, setError] = useState('');
  const [opened, setOpened] = useState(false);
  const [chosenEfforts, setChosenEfforts] = useState<ReadonlySet<string>>(new Set());
  const shortlist = 'choices' in review ? modelShortlist(review.choices, chosenEfforts) : [];
  const payload: OptimaPayload = 'choices' in review
    ? { source: review.source, models: shortlist.map(({ model }) => model) }
    : reviewedTask(draft);
  const validation = payload.source === 'observability' ? taskError(payload) : '';
  if (!current || authSignal.aborted) return null;
  function send() {
    if (opened || validation || authSignal.aborted) return;
    try {
      sendToOptima(payload);
      setError('');
      setOpened(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not open Optima. Try again.');
    }
  }
  return <Drawer title={'choices' in review ? 'Compare models in Optima' : 'Review task for Optima'}
    subtitle="Choose your organization and benchmark in Optima. No run starts automatically."
    onClose={close} footer={<>
      <button type="button" className="btn btn-secondary" onClick={close}>{opened ? 'Done' : 'Cancel'}</button>
      <button type="button" className="btn btn-primary" disabled={opened || !!validation} onClick={send}>Send to Optima</button>
    </>}>
    <div className="stack">
      {'choices' in review ? <>
        <p>Optima receives the public releases listed below. Your gateway names and provider settings stay here.</p>
        {shortlist.length < review.choices.length && <p className="muted">Models with the same release are grouped together.</p>}
        <ol className="optima-models stack">
          {shortlist.map(({ name, rankedEffort, model: { releaseSlug } }, i) => <li key={i}>
            <strong>{name}</strong>
            <div className="muted">{releaseSlug ?? 'Name stays private. Replace or remove this entry in Optima.'}</div>
            {releaseSlug && rankedEffort && <label className="row">
              <input type="checkbox" checked={chosenEfforts.has(releaseSlug)} disabled={opened} onChange={(event) => {
                const next = new Set(chosenEfforts);
                if (event.target.checked) next.add(releaseSlug);
                else next.delete(releaseSlug);
                setChosenEfforts(next);
              }} />
              Use the router’s {rankedEffort} reasoning effort
            </label>}
          </li>)}
        </ol>
      </> : <TaskFields span={review.span} tasks={review.tasks} draft={draft} disabled={opened}
        onChange={(next) => { setError(''); setDraft(next); }} />}
      <ErrorMessage error={validation || error} />
      {opened && <div role="status">Continue in the new tab. If the transfer failed, <button type="button" className="btn btn-ghost" onClick={() => setOpened(false)}>review again</button></div>}
    </div>
  </Drawer>;
}
