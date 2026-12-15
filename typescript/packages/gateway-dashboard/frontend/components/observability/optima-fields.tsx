/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect, useState } from 'react';
import * as client from '../../../src/client.js';
import type { SpanDetail } from '../../../src/observability-dto.js';
import { controlRequests } from '../../../src/user-management/shared.js';
import { Field } from '../common.js';
import { useGateway } from '../gateway.js';
import type { OptimaTask } from '../optima-transfer.js';
import { useUserManagement } from '../user-management/features.js';
import { capturedModel, type CapturedTask } from './optima-task.js';

type Draft = {
  index: number;
  prompt: string;
  criteria: string;
  systemPrompt: string;
  includeSystem: boolean;
  answer: string;
  includeAnswer: boolean;
  model?: OptimaTask['model'];
};

export function initialTask(tasks: readonly CapturedTask[], index = tasks.length - 1): Draft {
  const source = tasks[index];
  return {
    index, prompt: source?.prompt ?? '', criteria: '',
    systemPrompt: source?.systemPrompt ?? '', includeSystem: false,
    answer: source?.answer ?? '', includeAnswer: false,
  };
}

// Build only from the fields reviewed here. The span and private identifiers stay local.
export function reviewedTask({ prompt, criteria, systemPrompt, includeSystem, model, answer, includeAnswer }: Draft): OptimaTask {
  return {
    source: 'observability', prompt,
    ...(includeSystem ? { systemPrompt } : {}),
    ...(model ? { model } : {}),
    ...(includeAnswer ? { answer } : criteria.trim() ? { criteria } : {}),
  };
}

export function taskError(task: OptimaTask): string {
  const fields = [
    ['prompt', task.prompt, 32_000],
    ['system prompt', task.systemPrompt, 32_000],
    ['answer criteria', task.criteria, 4_000],
    ['correct answer', task.answer, 10_000],
  ] as const;
  const encoder = new TextEncoder();
  for (const [name, value, limit] of fields) {
    if (value === undefined) continue;
    if (!value.trim()) return `Enter the ${name}.`;
    if (value.includes('\0')) return `Remove null characters from the ${name}.`;
    if (encoder.encode(value).length > limit) return `Shorten the ${name} to ${limit.toLocaleString('en-US')} bytes or fewer.`;
  }
  return '';
}

function useOriginalModel(span: SpanDetail) {
  const { request } = useGateway();
  const um = useUserManagement();
  const allowed = um === null || um.canInstallWide('catalogue.read');
  const session = um !== null;
  const [model, setModel] = useState<OptimaTask['model']>();
  useEffect(() => {
    if (!allowed) return;
    const abort = new AbortController();
    const spec = session ? controlRequests.catalogueGroups() : client.listCompiledGroupsRequest();
    void request(spec, abort.signal).then((json) => {
      if (!abort.signal.aborted) setModel(capturedModel(span, client.parseCompiledGroups(json), client.parseCompiledDeployments(json)));
    }).catch(() => {
      // Without a verified public mapping the user can still send the prompt.
      if (!abort.signal.aborted) setModel(undefined);
    });
    return () => abort.abort();
  }, [allowed, request, session, span]);
  return model;
}

export function TaskFields({ span, tasks, draft, disabled, onChange }: {
  span: SpanDetail;
  tasks: readonly CapturedTask[];
  draft: Draft;
  disabled: boolean;
  onChange: (draft: Draft) => void;
}) {
  const source = tasks[draft.index]!;
  const model = useOriginalModel(span);
  return <>
    <p>Review what goes to Artificial Analysis. Remove secrets and personal data before sending.</p>
    {tasks.length > 1 && <Field label="User message">
      <select className="input" value={draft.index} disabled={disabled}
        onChange={(event) => onChange(initialTask(tasks, Number(event.target.value)))}>
        {tasks.map((_, i) => <option key={i} value={i}>Message {i + 1} of {tasks.length}</option>)}
      </select>
    </Field>}
    <Field label="Prompt">
      <textarea className="input" rows={4} value={draft.prompt} disabled={disabled}
        onChange={(event) => onChange({ ...draft, prompt: event.target.value })} />
    </Field>
    {source.systemPrompt && <label className="row">
      <input type="checkbox" checked={draft.includeSystem} disabled={disabled}
        onChange={(event) => onChange({ ...draft, includeSystem: event.target.checked })} />
      Include system prompt
    </label>}
    {draft.includeSystem && <Field label="System prompt">
      <textarea className="input" rows={4} value={draft.systemPrompt} disabled={disabled}
        onChange={(event) => onChange({ ...draft, systemPrompt: event.target.value })} />
    </Field>}
    {model && <label className="row">
      <input type="checkbox" checked={!!draft.model} disabled={disabled}
        onChange={(event) => onChange({ ...draft, model: event.target.checked ? { releaseSlug: model.releaseSlug } : undefined })} />
      Include original model ({model.releaseSlug})
    </label>}
    {draft.model && model?.effort && <label className="row">
      <input type="checkbox" checked={!!draft.model.effort} disabled={disabled}
        onChange={(event) => onChange({ ...draft, model: event.target.checked ? model : { releaseSlug: model.releaseSlug } })} />
      Include reasoning effort ({model.effort})
    </label>}
    {source.answer && <label className="row">
      <input type="checkbox" checked={draft.includeAnswer} disabled={disabled}
        onChange={(event) => onChange({ ...draft, includeAnswer: event.target.checked })} />
      Use response as correct answer
    </label>}
    {draft.includeAnswer ? <Field label="Correct answer" hint="Optima will grade against this answer. Check it before sending.">
      <textarea className="input" rows={4} value={draft.answer} disabled={disabled}
        onChange={(event) => onChange({ ...draft, answer: event.target.value })} />
    </Field> : <Field label="Answer criteria (optional)">
      <textarea className="input" rows={3} placeholder="What should a good answer include?" value={draft.criteria}
        disabled={disabled} onChange={(event) => onChange({ ...draft, criteria: event.target.value })} />
    </Field>}
    <p className="muted">Optima can hold this task for up to 10 minutes while you sign in.</p>
  </>;
}
