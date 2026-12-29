import Link from 'next/link';
import { useRouter } from 'next/router';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import * as client from '../../src/client.js';
import { HttpError, useGateway } from './gateway.js';
import { HighlightedCode } from './highlighted-code.js';
import { Markdown } from './markdown.js';
import { ModelCombo } from './model-combo.js';
import { CopyButton } from './user-management/copy-button.js';
import { useCatalogueModels, useUserManagement } from './user-management/features.js';
import { PlaygroundKeyPicker, playgroundKeyUsable, usePlaygroundKeys } from './user-management/playground-keys.js';
import { ScopeBanner } from './user-management/scope-guard.js';
import { useLoaded } from './user-management/use-loaded.js';
import { useWorkspaceScope } from './user-management/workspace-scope.js';
import { availabilitySummary, parseWorkspaceAvailability, workspacesRequests } from '../../src/user-management/workspaces.js';
import { CLIENT_DIALECTS, preferredModel } from '../../src/model-choice.js';
import { PageHead, Tabs, readPreference, writePreference } from './common.js';
import { playgroundModelSelection, playgroundOutputUsdPerMillion, playgroundProviderHint, playgroundProviderOptions, selectPlaygroundModel } from './models-playground.js';

/** How long Send waits for the key's budget before it falls back to the default without it. */
const PLAYGROUND_BUDGET_READ_MS = 5_000;

type Fields = Record<string, string | boolean>;
const defaults: Fields = {
  'test-model': '',
  // The provider the request is pinned to in x-tokedex-provider; blank for any.
  'pg-provider': '',
  'test-prompt': 'Explain what an API gateway does in one sentence.',
  'test-endpoint': 'chat',
  'example-select': 'simple-chat',
  'example-modified': false,
  'pg-system': '',
  'pg-temperature': '',
  'pg-top-p': '',
  'pg-max-tokens': '',
  // Set once the person edits Max output; until then the field shows and sends the default.
  'pg-max-tokens-chosen': false,
  'pg-seed': '',
  'pg-top-logprobs': '3',
  'pg-reasoning-effort': '',
  'pg-schema': '',
  'pg-task-type': 'general',
  'pg-project-id': 'playground',
  'pg-project-name': 'Playground',
  'pg-tags': 'playground',
  'pg-trajectory-id': 'traj_playground',
  'test-stream': false,
  'pg-json': false,
  'pg-tool': false,
  'pg-parallel': false,
  'pg-logprobs': false,
  'pg-trace': true,
  'pg-capture-text': false,
  'pg-new-trajectory': true,
  'pg-auto-run': true,
};
interface Example {
  id: string;
  label: string;
  prompt: string;
  endpoint?: client.PlaygroundEndpoint;
  stream?: boolean;
  system?: string;
  params?: client.PlaygroundParams;
}
const examples: Example[] = [
  {
    id: 'simple-chat',
    label: 'Simple chat',
    prompt: String(defaults['test-prompt']),
  },
  {
    id: 'streaming-chat',
    label: 'Streaming chat',
    stream: true,
    prompt: 'Write a short haiku about reverse proxies.',
  },
  {
    id: 'system-prompt-persona',
    label: 'System prompt (persona)',
    system: 'You are a pirate; answer in character.',
    prompt: 'Describe what an API gateway does.',
  },
  {
    id: 'structured-output',
    label: 'Structured output',
    prompt:
      'France: include capital, population (number), and ISO 3166-1 alpha-2 country code.',
    params: {
      jsonMode: true,
      structuredOutput: {
        name: 'country',
        strict: true,
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['capital', 'population', 'countryCode'],
          properties: {
            capital: { type: 'string' },
            population: { type: 'number' },
            countryCode: { type: 'string' },
          },
        },
      },
    },
  },
  {
    id: 'tool-calling',
    label: 'Tool calling',
    prompt: "What's the weather in Paris right now?",
    params: { toolMode: true },
  },
  {
    id: 'reasoning',
    label: 'Reasoning',
    prompt:
      'A bat and a ball cost $1.10 total. The bat costs $1.00 more than the ball. How much is the ball?',
    params: { reasoningEffort: 'high' },
  },
  {
    id: 'anthropic-messages',
    label: 'Anthropic Messages',
    endpoint: 'messages',
    prompt: 'Give me three fun facts about octopuses.',
  },
  {
    id: 'responses-api',
    label: 'Responses API',
    endpoint: 'responses',
    prompt: 'Summarize: The quick brown fox jumped over the lazy dog.',
  },
  {
    id: 'responses-streaming',
    label: 'Responses streaming',
    endpoint: 'responses',
    stream: true,
    prompt: 'List three benefits of an API gateway.',
  },
];
function exampleFields(example: Example): Fields {
  return {
    'test-prompt': example.prompt,
    'test-endpoint': example.endpoint ?? 'chat',
    'test-stream': !!example.stream,
    'pg-system': example.system ?? '',
    'pg-json': example.params?.jsonMode === true,
    'pg-tool': example.params?.toolMode === true,
    'pg-parallel': example.params?.parallelTools === true,
    'pg-reasoning-effort': example.params?.reasoningEffort ?? '',
    'pg-schema': example.params?.structuredOutput ? JSON.stringify(example.params.structuredOutput, null, 2) : '',
  };
}
interface Session {
  preferencesLoaded: boolean;
  fields: Fields;
  conversation: boolean;
  thread: client.ChatMessage[];
  responses?: ResponsesTurn | undefined;
  messages?: MessagesTurn | undefined;
  pin: Pick<client.PinnedTrajectory, 'pinned' | 'base'>;
  text: string;
  raw: unknown;
  trace: string;
  execution: Execution;
  results: Record<string, string>;
}
interface ResponsesTurn {
  request: client.PlaygroundRequestInput;
  input: readonly unknown[];
  output: readonly unknown[];
  previous?: ResponsesTurn | undefined;
}
interface MessagesTurn {
  input: readonly client.MessagesMessage[];
  output: readonly unknown[];
  prompt: string;
  previous?: MessagesTurn | undefined;
}
const numericControls: Record<string, { min?: number; max?: number; step: number | 'any' }> = {
  'pg-temperature': { min: 0, max: 2, step: 'any' },
  'pg-top-p': { min: 0, max: 1, step: 'any' },
  'pg-max-tokens': { min: 1, step: 1 },
  'pg-seed': { step: 1 },
  'pg-top-logprobs': { min: 0, max: 20, step: 1 },
};
const initial: Session = {
  preferencesLoaded: false,
  fields: defaults,
  conversation: false,
  thread: [],
  pin: { pinned: '', base: '' },
  text: '',
  raw: null,
  trace: '',
  execution: { status: 'idle' },
  results: {},
};

// Draft changes discard the current result, not ordinary completed native history.
// An unresolved tool turn cannot survive independently of the run that owns it.
function clearRun(s: Session, fresh = false): Session {
  const unresolved = !fresh && s.thread.at(-1)?.tool_calls?.length
    ? s.thread.map((turn) => turn.role).lastIndexOf('user') : -1;
  const thread = fresh ? [] : s.thread.at(-1)?.tool_calls?.length
    ? s.thread.slice(0, Math.max(0, unresolved))
    : s.thread;
  const responsePending = !!client.extractResponsesToolCalls(s.responses?.output ?? []).length;
  const messagePending = !!client.extractMessagesToolCalls(s.messages?.output ?? []).length;
  const responses = fresh || !s.conversation ? undefined : responsePending ? s.responses?.previous : s.responses;
  const messages = fresh || !s.conversation ? undefined : messagePending ? s.messages?.previous : s.messages;
  const discardedPrompt = unresolved >= 0 ? s.thread[unresolved]!.content
    : !fresh && responsePending ? s.responses?.request.prompt
    : !fresh && messagePending ? s.messages?.prompt : undefined;
  return {
    ...s,
    fields: discardedPrompt !== undefined && !String(s.fields['test-prompt'] ?? '').trim()
      ? { ...s.fields, 'test-prompt': discardedPrompt } : s.fields,
    text: '',
    raw: null,
    trace: '',
    execution: { status: 'idle' },
    results: {},
    thread,
    responses,
    messages,
    pin: thread.length || responses || messages ? s.pin : { pinned: '', base: '' },
  };
}
// A refusal belongs to the current owner only. Unusable-key masking must not
// erase the reason, but owner replacement still uses the unconditional clear.
function clearUnavailable(s: Session): Session {
  const cleared = clearRun(s);
  return s.execution.status === 'error' && s.execution.refused
    ? { ...cleared, raw: s.raw, execution: s.execution } : cleared;
}
const SessionContext = createContext<
  [Session, Dispatch<SetStateAction<Session>>] | null
>(null);
export function PlaygroundSession({ children }: { children: ReactNode }) {
  const state = useState(initial);
  const { authSignal, userManagement } = useGateway();
  const held = usePlaygroundKeys();
  // Who calls models, not which token: the session's playground key renewed
  // is the same caller, so its conversation carries on.
  const keyIdentity = userManagement === null ? null : held?.identity ?? '';
  const usable = userManagement === null || held?.usable === true;
  const owner = useRef({ authSignal, keyIdentity });
  const changed = owner.current.authSignal !== authSignal || owner.current.keyIdentity !== keyIdentity;
  // This provider outlives the page. Key/session changes while elsewhere must
  // not restore the previous principal's conversation on returning here.
  useEffect(() => {
    if (changed) state[1]((s) => clearRun(s, true));
    owner.current = { authSignal, keyIdentity };
    const clear = () => state[1]((s) => clearRun(s, true));
    authSignal.addEventListener('abort', clear);
    return () => authSignal.removeEventListener('abort', clear);
  }, [authSignal, keyIdentity]);
  useEffect(() => {
    if (!usable) state[1](clearUnavailable);
  }, [usable]);
  useEffect(() => {
    const saved = readPreference<Fields>('tokedex-playground', {});
    const fields = { ...defaults };
    for (const [key, value] of Object.entries(saved))
      if (typeof value === typeof fields[key]) fields[key] = value;
    // Saved before the default existed: a typed value stays the person's choice.
    if (!('pg-max-tokens-chosen' in saved) && String(fields['pg-max-tokens']).trim() !== '') fields['pg-max-tokens-chosen'] = true;
    if (!examples.some((ex) => ex.id === fields['example-select']))
      fields['example-select'] = '';
    const selection = /^\/playground\/?$/.test(window.location.pathname)
      ? playgroundModelSelection(window.location.search) : null;
    const selected = selectPlaygroundModel(fields, selection);
    if (selected !== fields) writePreference('tokedex-playground', selected);
    state[1]((s) => ({ ...s, fields: selected, preferencesLoaded: true }));
  }, []);
  return (
    <SessionContext.Provider value={[changed ? clearRun(state[0], true) : !usable ? clearUnavailable(state[0]) : state[0], state[1]]}>{children}</SessionContext.Provider>
  );
}

type ModelDiscovery =
  | { status: 'idle' | 'loading' }
  | { status: 'success'; models: readonly client.PublicModelView[] }
  | { status: 'error'; error: string };

type Execution =
  | { status: 'idle' }
  | { status: 'running'; message: string }
  | { status: 'success'; message: string; note: string; served?: string }
  | { status: 'error'; message: string; refused?: boolean }
  | { status: 'aborted' };

/** What the Playground says when the gateway serves no model at all yet: connect a provider. */
function NoModelsYet() {
  const um = useUserManagement();
  if (um !== null && !um.canInstallWide('credentials.read')) return <>No models are set up yet. Ask an administrator to add a provider.</>;
  return (
    <>
      No models are set up yet. <Link href="/providers/">Add a provider key</Link> and they appear here.
    </>
  );
}

export function Playground() {
  const router = useRouter();
  const session = useContext(SessionContext)!;
  const [state, setState] = session;
  const { fields, thread, pin } = state;
  const autoRun = useRef(fields['pg-auto-run'] === true);
  autoRun.current = fields['pg-auto-run'] === true;
  const { sessionKey, authSignal, request, send, sendInference } = useGateway();
  // With user management on, `/v1` takes an inference key, never the
  // session: model calls use the key the picker holds, and a refusal of that
  // key is the key's, never the session expiring.
  const um = useUserManagement();
  const userManagement = um !== null;
  const held = usePlaygroundKeys();
  // The models the key's workspace keeps from it are not listed: say how many, and why.
  const scope = useWorkspaceScope();
  const keyWorkspace = userManagement ? held?.workspaceId ?? null : null;
  const workspaceAvailability = useLoaded(keyWorkspace === null ? null : workspacesRequests.availability(keyWorkspace), parseWorkspaceAvailability);
  const availabilityNotice = workspaceAvailability.value === null || scope === null || held?.selected?.source !== 'session' ? null : availabilitySummary(workspaceAvailability.value, scope.name).text;
  const inferenceKey = userManagement ? held?.selected?.token ?? '' : null;
  const keyIdentity = userManagement ? held?.identity ?? '' : null;
  const keyReady = !userManagement || held?.usable === true;
  // The status line follows the picker: a session that may not use the Playground, works in no workspace to make its key in, or whose key could not be made, gets no "getting a key".
  const mayMint = held?.makesSessionKey === true;
  const mintFailed = held?.sessionKey.status === 'failed';
  const sendModel = (spec: client.RequestSpec, signal?: AbortSignal) =>
    inferenceKey === null ? send(spec, signal) : sendInference(spec, inferenceKey, signal);
  const requestModel = async (spec: client.RequestSpec, signal?: AbortSignal): Promise<unknown> => {
    if (inferenceKey === null) return request(spec, signal);
    const response = await sendModel(spec, signal);
    const json: unknown = await response.json().catch(() => null);
    if (response.status === 401 && !signal?.aborted && !authSignal.aborted &&
        access.current.authSignal === authSignal && access.current.inferenceKey === inferenceKey)
      held?.markRejected(inferenceKey);
    if (!response.ok) throw new HttpError(response.status, client.describeError(json));
    return json;
  };
  const [discovery, setDiscovery] = useState<ModelDiscovery>({
    status: 'idle',
  });
  const [modelRefresh, setModelRefresh] = useState(0);
  const [directAddress, setDirectAddress] = useState('');
  const [capture, setCapture] = useState<boolean | null>(null);
  const [projects, setProjects] = useState<string[]>([]);
  const [tab, setTab] = useState('Response');
  const responseTabs = useId();
  const responseViews = ['Response', 'Raw', 'cURL'];
  const { execution, results } = state;
  const resultValues = useRef(results);
  resultValues.current = results;
  const resultGeneration = useRef(0);
  const displayedResultGeneration = resultGeneration.current;
  function setResults(values: Record<string, string>, generation: number) {
    if (generation !== resultGeneration.current) return;
    resultValues.current = values;
    setState((s) => {
      if (generation !== resultGeneration.current) return s;
      const fields = { ...s.fields, 'example-modified': true };
      writePreference('tokedex-playground', fields);
      return { ...s, results: values, fields };
    });
  }
  const [badNumbers, setBadNumbers] = useState<Record<string, boolean>>({});
  // Whether the person chose or typed the model in this visit: a model only
  // restored from last time, or chosen for them, may be replaced.
  const picked = useRef(false);
  const [modelNotice, setModelNotice] = useState('');
  const running = execution.status === 'running';
  // Synchronous ownership also blocks duplicate submissions before React renders.
  const controller = useRef<AbortController | null>(null);
  const retry = useRef<{ controller: AbortController; restore: () => void;
    snapshot: () => Pick<Session, 'thread' | 'responses' | 'messages' | 'conversation' | 'pin' | 'results'>;
    responsesRequest?: client.RequestSpec } | null>(null);
  const revision = useRef(0);
  const access = useRef({ authSignal, inferenceKey, keyReady });
  access.current = { authSignal, inferenceKey, keyReady };
  const previousAccess = useRef({ authSignal, keyIdentity, inferenceKey });
  function invalidate(fresh = false, unavailable = false) {
    const snapshot = retry.current?.controller === controller.current ? retry.current?.snapshot() : undefined;
    revision.current++;
    controller.current?.abort();
    controller.current = null;
    retry.current = null;
    resultGeneration.current++;
    resultValues.current = {};
    setState((s) => {
      // Native streaming views are provisional. Draft replacement must start
      // from the last settled round, never promote an in-flight output to history.
      const restored = snapshot ? { ...s, ...snapshot } : s;
      return unavailable ? clearUnavailable(restored) : clearRun(restored, fresh);
    });
  }
  function stopRun() {
    const active = controller.current;
    if (!active) return;
    if (retry.current?.controller === active) retry.current.restore();
    active.abort();
    controller.current = null;
    retry.current = null;
  }
  useEffect(() => {
    // The provider loads saved fields before a client-side navigation can
    // replace them; child effects must not persist defaults over preferences.
    if (!router.isReady || !state.preferencesLoaded) return;
    const selection = playgroundModelSelection(window.location.search);
    if (selection === null) return;
    // A model link is an explicit choice, even when discovery does not list it.
    picked.current = true;
    setModelNotice('');
    if (fields['test-model'] === selection.model && fields['test-endpoint'] === selection.endpoint) return;
    invalidate(true);
    setState((s) => {
      const next = selectPlaygroundModel(s.fields, selection);
      writePreference('tokedex-playground', next);
      return { ...s, fields: next };
    });
  }, [router.isReady, router.asPath, state.preferencesLoaded]);
  useEffect(() => {
    // Authentication and key changes invalidate even an identical request body.
    const previous = previousAccess.current;
    if (previous.authSignal !== authSignal || previous.keyIdentity !== keyIdentity) invalidate(true);
    // A renewed session key keeps Chat and Messages conversations, whose
    // history is all here; a Responses conversation starts again, because
    // what it replays was answered to the key that ended.
    else if (previous.inferenceKey !== inferenceKey) setState((s) => (s.responses ? clearRun(s, true) : s));
    previousAccess.current = { authSignal, keyIdentity, inferenceKey };
    const stop = () => invalidate(true);
    authSignal.addEventListener('abort', stop);
    return () => authSignal.removeEventListener('abort', stop);
  }, [authSignal, keyIdentity, inferenceKey]);
  useEffect(() => {
    if (!keyReady) invalidate(false, true);
  }, [keyReady]);
  useEffect(
    () => () => stopRun(),
    [],
  );
  const str = (id: string) => String(fields[id] ?? '');
  const checked = (id: string) => fields[id] === true;
  const endpoint = str('test-endpoint') as client.PlaygroundEndpoint;
  const conversation = state.conversation;
  function update(id: string, value: string | boolean) {
    if (id === 'test-model') {
      picked.current = true;
      setModelNotice('');
    }
    if (id === 'test-model' && fields[id] === value) return;
    // A pin names providers of one model: another model starts unpinned.
    const nextFields: Fields = { ...fields, [id]: value, ...(id === 'test-model' ? { 'pg-provider': '' } : {}), ...(id === 'pg-max-tokens' ? { 'pg-max-tokens-chosen': true } : {}) };
    // These controls replace the draft even when a pending Responses request
    // freezes its wire options. Other edits matter only if the builder changes
    // the effective body or headers; auto-run itself changes neither.
    let replaces = ['test-endpoint', 'test-model', 'test-prompt'].includes(id);
    if (!replaces && id !== 'pg-auto-run') {
      try {
        // A continuation stays frozen throughout receive, even while its new
        // provisional output has no calls. Only the matching active run owns it.
        const frozen = retry.current?.controller === controller.current ? retry.current.responsesRequest : undefined;
        const spec = (draft: Fields) => frozen ?? requestFor(tracing(true, draft), true, conversation ? thread : [], resultValues.current, draft).spec;
        replaces = JSON.stringify(spec(fields)) !== JSON.stringify(spec(nextFields));
      } catch (error) {
        if (!(error instanceof client.ClientError)) throw error;
        replaces = true;
      }
    }
    if (replaces) invalidate(id === 'test-endpoint');
    autoRun.current = nextFields['pg-auto-run'] === true;
    setState((s) => {
      const next: Fields = { ...s.fields, [id]: value, ...(id === 'test-model' ? { 'pg-provider': '' } : {}), ...(id === 'pg-max-tokens' ? { 'pg-max-tokens-chosen': true } : {}) };
      next['example-modified'] = true;
      writePreference('tokedex-playground', next);
      return { ...s, fields: next };
    });
  }
  useEffect(() => {
    const abort = new AbortController();
    const ready = keyReady && (inferenceKey === null ? !!sessionKey : inferenceKey !== '');
    setDiscovery({ status: ready ? 'loading' : 'idle' });
    setDirectAddress('');
    if (!ready) return;
    void requestModel(client.listModelsRequest(), abort.signal)
      .then(client.parseModels)
      .then((models) => {
        if (!abort.signal.aborted) setDiscovery({ status: 'success', models });
      })
      .catch((e: unknown) => {
        if (!abort.signal.aborted) {
          setDiscovery({
            status: 'error',
            error: e instanceof Error ? e.message : String(e),
          });
        }
      });
    return () => abort.abort();
  }, [sessionKey, request, modelRefresh, inferenceKey, keyReady]);
  useEffect(() => {
    const refresh = () => setModelRefresh((revision) => revision + 1);
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    setCapture(null);
    setProjects([]);
    if (!sessionKey) return;
    void request(client.storeStatusRequest(), abort.signal)
      .then(client.parseStoreStatus)
      .then((status) => {
        if (!abort.signal.aborted) {
          setCapture(status.captureText);
          if (!status.captureText) setState((s) => ({ ...s, fields: { ...s.fields, 'pg-capture-text': false } }));
        }
      })
      .catch(() => {});
    void request(client.usageRequest('project'), abort.signal)
      .then(client.parseUsage)
      .then((view) => {
        if (!abort.signal.aborted)
          setProjects(view.data.map((row) => row.name));
      })
      .catch(() => {});
    return () => abort.abort();
  }, [sessionKey, request]);
  const candidates = client.playgroundModelCandidates(
    discovery.status === 'success' ? discovery.models : [],
    endpoint,
  );
  const suggestions = candidates.map((candidate) => candidate.id);
  // The providers this model can be pinned to for the key, named and judged as its workspace reports them.
  const modelRow = discovery.status === 'success'
    ? discovery.models.find((row) => row.id === str('test-model').trim() && row.clientDialectId === (CLIENT_DIALECTS as Readonly<Record<string, string>>)[endpoint]) : undefined;
  const workspaceView = workspaceAvailability.value;
  const providerOptions = playgroundProviderOptions(modelRow?.providerIds ?? [], workspaceView === null ? null : {
    modelProviders: workspaceView.models.find((row) => row.id === str('test-model').trim())?.providers ?? [], providers: workspaceView.providers,
  });
  const providerHint = playgroundProviderHint(str('pg-provider'), providerOptions, scope?.name ?? null);
  const discoverySettled =
    discovery.status === 'success' || discovery.status === 'error';
  const model = str('test-model').trim();
  const address = JSON.stringify([endpoint, model]);
  const listed = suggestions.includes(model);
  const modelReady =
    keyReady && discoverySettled && !!model && (listed || directAddress === address);
  useEffect(() => setDirectAddress(''), [address]);
  // A layout effect, so the choice is drawn with the list it is made from: a
  // click between the two would have the choice land under the person's typing.
  useLayoutEffect(() => {
    // Until the person picks one, the model is one this key can call: the
    // saved choice when it still is, otherwise the gateway's preferred one,
    // saying so when it replaces a saved choice.
    if (discovery.status !== 'success' || picked.current) return;
    const raw = str('test-model');
    const current = raw.trim();
    // Left blank on purpose, or still callable: keep it.
    if ((raw !== '' && current === '') || (current && suggestions.includes(current))) return;
    const preferred = preferredModel(candidates);
    if (preferred === null || preferred === current) return;
    setState((s) => {
      const fields = { ...s.fields, 'test-model': preferred };
      writePreference('tokedex-playground', fields);
      return { ...s, fields };
    });
    setModelNotice(current ? `${current} isn't available to this key on this API, so the Playground chose ${preferred}.` : '');
  }, [discovery.status, suggestions.join('\0')]);
  const catalogueModels = useCatalogueModels();
  const modelMaxOutputTokens = catalogueModels
    ?.find((row) => row.id === str('test-model').trim())
    ?.clientProfiles?.[(CLIENT_DIALECTS as Readonly<Record<string, string>>)[endpoint] ?? '']?.maxOutputTokens;
  const maxTokensField = (draft: Fields) => ({ value: String(draft['pg-max-tokens'] ?? ''), chosen: draft['pg-max-tokens-chosen'] === true });
  // The gateway refuses a request whose max output, at the cheapest price it
  // could be served at, costs more than the key's budget has left today, so
  // the default stays inside that: read again for each model and after each run.
  // The key's budget, read for each key and model and again after each run.
  const [budgetRevision, setBudgetRevision] = useState(0);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) setBudgetRevision((revision) => revision + 1);
    wasRunning.current = running;
  }, [running]);
  const budgetFor = inferenceKey ?? '';
  const budgetRead = `${budgetFor}\0${model}\0${budgetRevision}`;
  const [budget, setBudget] = useState<{ read: string; for: string; remainingUsd: number | undefined } | null>(null);
  useEffect(() => {
    if (!inferenceKey || !keyReady || running) return;
    const abort = new AbortController();
    const settle = (remainingUsd: number | undefined) => {
      if (!abort.signal.aborted) setBudget({ read: budgetRead, for: budgetFor, remainingUsd });
    };
    // A read that fails, is refused or takes too long bounds nothing here: the
    // default falls back to the model's maximum and 16,384, and the gateway's own
    // pre-check still applies. It never marks the key rejected, which only a
    // model call does, and Send never waits on it for long.
    const deadline = setTimeout(() => { settle(undefined); abort.abort(); }, PLAYGROUND_BUDGET_READ_MS);
    void sendModel(client.keyLimitsRequest(), abort.signal)
      .then(async (response) => (response.ok ? client.remainingBudgetUsd(await response.json(), model) : undefined))
      .then(settle, () => settle(undefined))
      .finally(() => clearTimeout(deadline));
    return () => { clearTimeout(deadline); abort.abort(); };
  }, [budgetRead, keyReady, running]);
  const remainingUsd = budget?.for === budgetFor ? budget.remainingUsd : undefined;
  // Send waits only for the key's first read. A later one, for another model or
  // after a run, refreshes it, and until then the key's last read prices the cap.
  const budgetPending = !!inferenceKey && keyReady && !checked('pg-max-tokens-chosen') && budget?.for !== budgetFor;
  const outputUsdPerMillion = playgroundOutputUsdPerMillion(
    workspaceView?.models.find((row) => row.id === model)?.prices ?? [], str('pg-provider'), modelRow?.providerIds);
  const outputLimits: client.PlaygroundOutputLimits = { modelMaxOutputTokens, outputUsdPerMillion, remainingUsd };
  const defaultMaxOutput = client.playgroundMaxOutputTokens(maxTokensField(fields), outputLimits);
  // Nothing is sent without a cap the budget allows: not while it is read, and not once it is spent.
  const budgetHolds = budgetPending || defaultMaxOutput.spent;
  function paramsFor(draft: Fields): client.PlaygroundParams {
    const str = (id: string) => String(draft[id] ?? '');
    const checked = (id: string) => draft[id] === true;
    const number = (id: string) => str(id).trim() === '' ? undefined : Number(str(id));
    let structuredOutput: client.PlaygroundParams['structuredOutput'];
    try {
      if (str('pg-schema')) structuredOutput = JSON.parse(str('pg-schema')) as client.PlaygroundParams['structuredOutput'];
    } catch { /* Invalid persisted schema is reported below; the remaining controls still work. */ }
    return {
      stream: checked('test-stream'),
      temperature: number('pg-temperature'),
      topP: number('pg-top-p'),
      maxOutputTokens: client.playgroundMaxOutputTokens(maxTokensField(draft), outputLimits).maxOutputTokens,
      seed: number('pg-seed'),
      reasoningEffort: str('pg-reasoning-effort'),
      taskType: str('pg-task-type'),
      jsonMode: checked('pg-json'),
      structuredOutput,
      toolMode: checked('pg-tool'),
      parallelTools: checked('pg-parallel'),
      logprobs: checked('pg-logprobs'),
      topLogprobs: number('pg-top-logprobs'),
    };
  }
  let schemaError = '';
  try {
    if (str('pg-schema')) JSON.parse(str('pg-schema'));
  } catch {
    schemaError = 'Stored structured-output schema is invalid JSON. Choose a structured-output example to replace it.';
  }
  const params = paramsFor(fields);
  const pending = endpoint === 'responses'
    ? client.extractResponsesToolCalls(state.responses?.output ?? [])
    : endpoint === 'messages'
      ? client.extractMessagesToolCalls(state.messages?.output ?? [])
    : conversation && thread.at(-1)?.role === 'assistant'
      ? (thread.at(-1)?.tool_calls ?? [])
      : [];
  const frozenResponses = endpoint === 'responses' && (running
    ? retry.current?.controller === controller.current && !!retry.current?.responsesRequest
    : pending.length > 0);
  const effective = client.effectivePlaygroundParams(endpoint, params, pending.length > 0);
  const unavailable = (id: string) => {
    const control: Record<string, keyof client.PlaygroundParams> = {
      'test-stream': 'stream', 'pg-seed': 'seed', 'pg-task-type': 'taskType',
      'pg-json': 'jsonMode', 'pg-logprobs': 'logprobs', 'pg-top-logprobs': 'topLogprobs',
      'pg-parallel': 'parallelTools',
    };
    const key = control[id];
    return (key ? effective.disabled[key] : undefined) ??
      (id === 'pg-top-logprobs' && !checked('pg-logprobs') ? 'Enable Logprobs to configure Top logprobs.' : undefined);
  };
  const numberErrors: Record<string, string> = {};
  for (const [id, rule] of Object.entries(numericControls)) {
    if (unavailable(id)) continue;
    const value = Number(str(id));
    if (badNumbers[id] || !Number.isFinite(value)) numberErrors[id] = 'Enter a valid number.';
    else if (!str(id).trim()) continue;
    else if (rule.step === 1 && !Number.isInteger(value)) numberErrors[id] = 'Enter a whole number.';
    else if ((rule.min !== undefined && value < rule.min) || (rule.max !== undefined && value > rule.max)) {
      numberErrors[id] = rule.min !== undefined && rule.max !== undefined
        ? `Enter a value from ${rule.min} to ${rule.max}.`
        : rule.min !== undefined ? `Enter a value of at least ${rule.min}.` : `Enter a value no greater than ${rule.max}.`;
    }
  }
  const invalidNumber = frozenResponses ? undefined : Object.keys(numberErrors)[0];
  const numericFeedback = Object.keys(numberErrors).length > 0 && (
    <p id="pg-validation-summary" className={frozenResponses ? 'pg-hint' : 'form-error'} role="status">
      {frozenResponses
        ? 'These parameter errors apply to your next fresh request. You can still send tool results with the original settings.'
        : 'Fix the highlighted parameters before sending.'}
    </p>
  );
  function responsesInput(turn: ResponsesTurn, values: Readonly<Record<string, string>> = {}) {
    return [...turn.input, ...turn.output, ...client.extractResponsesToolCalls(turn.output).map((call) => ({
      type: 'function_call_output', call_id: call.id,
      output: values[call.id] ?? client.autoToolResultContent(call),
    }))];
  }
  function tracing(preview: boolean, draft = fields): client.PlaygroundTracing {
    const str = (id: string) => String(draft[id] ?? '');
    const checked = (id: string) => draft[id] === true;
    const base = str('pg-trajectory-id').trim();
    let trajectoryId = base;
    if (conversation) {
      const next = client.pinnedTrajectory(
        base,
        pin.pinned,
        pin.base,
        preview ? '…' : Math.random().toString(36).slice(2, 8),
      );
      trajectoryId = next.pinned;
      if (!preview) setState((s) => ({ ...s, pin: next }));
    } else if (checked('pg-new-trajectory') && base)
      trajectoryId = `${base}-${preview ? '…' : Math.random().toString(36).slice(2, 8)}`;
    return {
      trace: checked('pg-trace'),
      captureText: capture !== false && checked('pg-capture-text'),
      tags: str('pg-tags'),
      trajectoryId,
      projectId: str('pg-project-id'),
      projectName: str('pg-project-name'),
      provider: str('pg-provider'),
    };
  }
  function requestFor(
    trace: client.PlaygroundTracing,
    preview = false,
    chatThread: readonly client.ChatMessage[] = conversation ? thread : [],
    pendingResults: Readonly<Record<string, string>> = results,
    draft = fields,
  ) {
    const str = (id: string) => String(draft[id] ?? '');
    const endpoint = str('test-endpoint') as client.PlaygroundEndpoint;
    const active = preview && retry.current?.controller === controller.current ? retry.current?.responsesRequest : undefined;
    if (active && state.responses)
      return { spec: active, messages: [] as client.ChatMessage[], request: state.responses.request };
    const model = str('test-model').trim() || (preview ? 'MODEL' : '');
    const prompt = str('test-prompt').trim() || (preview ? 'PROMPT' : '');
    const input: client.PlaygroundRequestInput = frozenResponses && state.responses && pending.length
      ? { ...state.responses.request, responsesInput: responsesInput(state.responses, pendingResults) }
      : { endpoint, model, prompt, system: str('pg-system'), params: paramsFor(draft),
          tracing: trace, thread: chatThread, pendingResults,
          ...(endpoint === 'responses' && conversation && state.responses ? {
            responsesInput: [...state.responses.input, ...state.responses.output, { role: 'user', content: prompt }],
          } : {}),
          ...(endpoint === 'messages' && (conversation || pending.length) && state.messages ? {
            messagesInput: [...state.messages.input, { role: 'assistant', content: state.messages.output },
              { role: 'user', content: pending.length ? pending.map((call) => ({ type: 'tool_result', tool_use_id: call.id,
                content: pendingResults[call.id] ?? client.autoToolResultContent(call) })) : prompt }],
          } : {}),
        };
    return { ...client.buildPlaygroundRequest(input), request: input };
  }
  let preview: client.RequestSpec | undefined;
  let previewError = '';
  try {
    preview = requestFor(tracing(true), true).spec;
  } catch (error) {
    if (!(error instanceof client.ClientError)) throw error;
    previewError = error.message;
  }
  const origin = typeof window === 'undefined' ? undefined : window.location.origin;
  const curl = preview
    ? inferenceKey === null
      ? client.buildCurlCommand(preview, sessionKey, { origin })
      : ': "${TOKEDEX_API_KEY:?Set TOKEDEX_API_KEY first}" && ' + client.buildCurlCommand(preview, '$TOKEDEX_API_KEY', { tokenDisplay: 'env', origin })
    : `Request preview unavailable: ${previewError}`;

  async function run(toolResults = false) {
    if (controller.current || authSignal.aborted || budgetHolds) return;
    if (invalidNumber) {
      document.getElementById(invalidNumber)?.focus();
      return;
    }
    if (userManagement && !playgroundKeyUsable(held?.selected ?? null)) return;
    if (!modelReady) {
      invalidate();
      return;
    }
    if (
      !str('test-model').trim() ||
      (!toolResults && !str('test-prompt').trim())
    ) {
      invalidate();
      setState((s) => ({ ...s, execution: {
        status: 'error',
        message: !str('test-model').trim()
          ? 'enter a model id'
          : 'enter a message',
      } }));
      return;
    }
    const abort = new AbortController();
    const submittedRevision = ++revision.current;
    controller.current = abort;
    // Check both when scheduling and when React applies an update. Abort alone
    // is insufficient for transports that finish after ignoring cancellation.
    const ownsOwner = () =>
      revision.current === submittedRevision &&
      access.current.authSignal === authSignal && !authSignal.aborted &&
      access.current.inferenceKey === inferenceKey;
    const ownsRun = () => ownsOwner() && access.current.keyReady &&
      (!userManagement || playgroundKeyUsable(held?.selected ?? null));
    const isCurrent = () => ownsRun() && !abort.signal.aborted;
    const checkCurrent = () => { if (!isCurrent()) throw new DOMException('Run replaced', 'AbortError'); };
    const updateRun = (change: (s: Session) => Session) => {
      if (isCurrent()) setState((s) => isCurrent() ? change(s) : s);
    };
    const setExecution = (execution: Execution) => updateRun((s) => ({ ...s, execution }));
    // Only completed rounds are retryable. Provisional SSE calls never replace
    // this snapshot, including when the page unmounts during a first turn.
    let settled = {
      thread: conversation ? thread : [],
      responses: state.responses,
      messages: state.messages,
      conversation: state.conversation,
      pin: state.pin,
      results: toolResults ? { ...resultValues.current } : {},
    };
    retry.current = { controller: abort, snapshot: () => settled, restore: () => {
      if (!ownsRun() || controller.current !== abort) return;
      const snapshot = settled;
      resultGeneration.current++;
      resultValues.current = snapshot.results;
      setState((s) => ownsRun() ? { ...s, ...snapshot, trace: '', execution: { status: 'aborted' } } : s);
    } };
    updateRun((s) => ({ ...s, text: '', raw: null, trace: '', execution: { status: 'running', message: 'Running…' } }));
    const trace = toolResults && endpoint === 'responses' && state.responses
      ? state.responses.request.tracing : tracing(false);
    if (!toolResults) {
      resultValues.current = {};
      updateRun((s) => ({ ...s, results: {} }));
    }
    let refused = false;
    try {
      const built = requestFor(trace ?? {});
      const spec = built.spec;
      let working = built.messages;
      const input: unknown = JSON.parse(spec.body ?? '{}').input;
      let responseTurn: ResponsesTurn | undefined = endpoint === 'responses'
        ? { request: built.request, input: Array.isArray(input) ? input : [{ type: 'message', role: 'user', content: input }], output: [],
            previous: toolResults ? state.responses?.previous : state.conversation && state.responses ? { ...state.responses, previous: undefined } : undefined }
        : undefined;
      let messageTurn: MessagesTurn | undefined = endpoint === 'messages'
        ? { input: (JSON.parse(spec.body ?? '{}') as { messages: client.MessagesMessage[] }).messages, output: [],
            prompt: toolResults ? state.messages?.prompt ?? built.request.prompt : built.request.prompt,
            previous: toolResults ? state.messages?.previous : state.conversation && state.messages ? { ...state.messages, previous: undefined } : undefined }
        : undefined;
      async function receive(spec: client.RequestSpec, continuation = false) {
        checkCurrent();
        if (continuation && responseTurn && retry.current?.controller === abort)
          retry.current.responsesRequest = spec;
        let incoming = false;
        function beginOutput() {
          checkCurrent();
          if (incoming) return;
          incoming = true;
          // Results belong to this output turn, not its possibly reused call ids.
          // The settled retry snapshot still owns the submitted preceding edits.
          resultGeneration.current++;
          resultValues.current = {};
          updateRun((s) => ({ ...s, results: {} }));
        }
        const response = await sendModel(spec, abort.signal);
        checkCurrent();
        if (!response.ok) {
          const json = await response.json().catch(() => null);
          checkCurrent();
          if (response.status === 401 && inferenceKey !== null) {
            // Commit the current refusal before marking its key unusable. The
            // provider preserves only this diagnostic, never a previous result.
            refused = true;
            setState((s) => ownsOwner() && !abort.signal.aborted ? { ...clearRun(s), raw: json, execution: {
              status: 'error', message: client.describeError(json), refused: true,
            } } : s);
            held?.markRejected(inferenceKey);
            throw new HttpError(response.status, client.describeError(json));
          }
          updateRun((s) => ({ ...s, raw: json }));
          throw new Error(client.describeError(json));
        }
        if (JSON.parse(spec.body ?? '{}').stream === true && response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let events: client.ResponsesStream = { events: [], droppedEvents: 0, output: [], text: '' };
          let history: client.StreamEventHistory = { events: [], droppedEvents: 0 };
          let messageContent: Readonly<Record<number, unknown>> = {};
          let buffer = '',
            output = '';
          const drain = (flush = false) => {
            checkCurrent();
            const frames = buffer.split(/\r?\n\r?\n/);
            buffer = flush ? '' : (frames.pop() ?? '');
            for (const frame of frames) {
              const parsed = client.parseSseFrame(frame);
              if (parsed) {
                output += client.extractStreamTextDelta(parsed);
                if (responseTurn) {
                  events = client.appendResponsesEvent(events, parsed);
                  history = events;
                  if (events.error !== undefined) {
                    const raw = { events: events.events, droppedEvents: events.droppedEvents };
                    updateRun((s) => ({ ...s, raw }));
                    throw new client.ClientError(events.error);
                  }
                } else {
                  history = client.appendStreamEvent(history, parsed);
                  if (endpoint === 'messages') {
                    if ((parsed as { type?: string }).type === 'error') throw new client.ClientError(client.describeError(parsed));
                    messageContent = client.appendMessagesEvent(messageContent, parsed);
                    if (Object.values(messageContent).some((block) => ['text', 'tool_use'].includes((block as { type: string }).type)))
                      output = client.parseMessagesText({ content: Object.values(messageContent) });
                  }
                }
              }
            }
            const raw = { events: history.events, droppedEvents: history.droppedEvents };
            beginOutput();
            if (responseTurn) {
              const snapshot = { ...responseTurn, output: events.output };
              responseTurn = snapshot;
              const calls = client.extractResponsesToolCalls(events.output);
              const text = events.text
                ? [events.text, client.formatToolCalls(calls)].filter(Boolean).join('\n\n')
                : calls.length || flush ? client.parseResponsesText({ output: events.output }) : '';
              updateRun((s) => ({ ...s, responses: snapshot, text, raw }));
            } else if (messageTurn) {
              const snapshot = { ...messageTurn, output: Object.values(messageContent) };
              messageTurn = snapshot;
              updateRun((s) => ({ ...s, messages: snapshot, text: output, raw }));
            } else updateRun((s) => ({ ...s, text: output, raw }));
          };
          for (;;) {
            const chunk = await reader.read();
            checkCurrent();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            drain();
          }
          buffer += decoder.decode();
          drain(true);
          if (endpoint === 'chat') working.push({ role: 'assistant', content: output });
          if (messageTurn) {
            const content = Object.values(messageContent);
            if (content.some((block) => (block as { type: string; input?: unknown }).type === 'tool_use' && typeof (block as { input?: unknown }).input === 'string'))
              throw new client.ClientError('Messages tool input was incomplete. Retry this turn.');
            if (content.length) {
              const text = client.parseMessagesText({ content });
              updateRun((s) => ({ ...s, text }));
            }
            messageTurn = { ...messageTurn, output: content };
          }
        } else {
          const json: unknown = await response.json();
          checkCurrent();
          beginOutput();
          const text =
            endpoint === 'responses'
              ? client.parseResponsesText(json)
              : endpoint === 'messages'
                ? client.parseMessagesText(json)
                : client.parseTestCallText(json);
          updateRun((s) => ({ ...s, raw: json, text }));
          if (responseTurn) {
            const output = (json as { output: unknown[] }).output;
            const snapshot = { ...responseTurn, output };
            responseTurn = snapshot;
            updateRun((s) => ({ ...s, responses: snapshot }));
          }
          if (endpoint === 'chat')
            working.push(client.extractAssistantMessage(json));
          if (messageTurn) messageTurn = { ...messageTurn, output: (json as { content: unknown[] }).content };
        }
        return response;
      }
      function settleRound() {
        checkCurrent();
        const currentResults = { ...resultValues.current };
        const keepThread = endpoint === 'chat' && (settled.conversation || !!working.at(-1)?.tool_calls?.length);
        const keepNative = !!(responseTurn && client.extractResponsesToolCalls(responseTurn.output).length) ||
          !!(messageTurn && client.extractMessagesToolCalls(messageTurn.output).length);
        settled = {
          thread: keepThread ? [...working] : settled.thread,
          responses: responseTurn,
          messages: messageTurn,
          conversation: keepThread || keepNative || settled.conversation,
          pin: keepThread || keepNative || settled.conversation ? { pinned: trace?.trajectoryId ?? '', base: str('pg-trajectory-id').trim() } : settled.pin,
          results: currentResults,
        };
        const snapshot = settled;
        updateRun((s) => ({ ...s, ...snapshot }));
      }
      const response = await receive(spec, toolResults);
      settleRound();
      const isThread =
        settled.conversation || !!working.at(-1)?.tool_calls?.length ||
        !!(responseTurn && client.extractResponsesToolCalls(responseTurn.output).length) ||
        !!(messageTurn && client.extractMessagesToolCalls(messageTurn.output).length);
      if (isThread) {
        // Internal prompt clearing is not a user edit and must not cancel the run.
        if (!toolResults) updateRun((s) => {
          const fields = { ...s.fields, 'test-prompt': '' };
          writePreference('tokedex-playground', fields);
          return { ...s, fields };
        });
      }
      let rounds = 0;
      while (isCurrent() && responseTurn && autoRun.current && rounds < 4) {
        const calls = client.extractResponsesToolCalls(responseTurn.output);
        if (!calls.length) break;
        const previous = responseTurn;
        responseTurn = {
          ...previous,
          input: responsesInput(previous, resultValues.current),
          output: [],
        };
        setExecution({ status: 'running', message: `Auto-running tools — round ${++rounds}` });
        await receive(client.buildPlaygroundRequest({ ...responseTurn.request, responsesInput: responseTurn.input }).spec, true);
        settleRound();
      }
      while (
        isCurrent() &&
        endpoint === 'chat' &&
        isThread &&
        autoRun.current &&
        working.at(-1)?.tool_calls?.length &&
        rounds < 4
      ) {
        const next = requestFor(trace ?? {}, false, working, resultValues.current);
        setExecution({
          status: 'running',
          message: `Auto-running tools — round ${++rounds}`,
        });
        working = next.messages;
        await receive(next.spec);
        settleRound();
      }
      while (isCurrent() && messageTurn && autoRun.current && rounds < 4) {
        const calls = client.extractMessagesToolCalls(messageTurn.output);
        if (!calls.length) break;
        messageTurn = { ...messageTurn, input: [...messageTurn.input,
          { role: 'assistant', content: messageTurn.output },
          { role: 'user', content: calls.map((call) => ({ type: 'tool_result', tool_use_id: call.id,
            content: resultValues.current[call.id] ?? client.autoToolResultContent(call) })) }], output: [] };
        setExecution({ status: 'running', message: `Auto-running tools — round ${++rounds}` });
        await receive(client.buildPlaygroundRequest({ ...built.request, messagesInput: messageTurn.input }).spec);
        settleRound();
      }
      const remaining = responseTurn ? client.extractResponsesToolCalls(responseTurn.output).length
        : messageTurn ? client.extractMessagesToolCalls(messageTurn.output).length : working.at(-1)?.tool_calls?.length;
      updateRun((s) => ({ ...s, trace: trace?.trace ? (trace.trajectoryId ?? '') : '' }));
      const served = response.headers.get('x-tokedex-provider');
      setExecution({
        status: 'success',
        ...(served === null ? {} : { served }),
        note: rounds
          ? `${rounds} tool rounds${remaining ? ' — cap reached' : ''}`
          : '',
        message: remaining
          ? 'Respond with tool results below'
          : `${response.status} OK${responseTurn && retry.current?.responsesRequest ? ' — original request settings; edits apply to the next request.' : ''}`,
      });
    } catch (e) {
      // Explicit Stop restores synchronously. An aborted catch must never
      // restore over a replacement draft, key, navigation retry, or newer run.
      if (!refused && isCurrent() && controller.current === abort) {
        const snapshot = settled;
        resultGeneration.current++;
        resultValues.current = snapshot.results;
        updateRun((s) => ({ ...s, ...snapshot, trace: '', execution: {
          status: 'error', message: e instanceof Error ? e.message : String(e),
        } }));
      }
    } finally {
      if (controller.current === abort) controller.current = null;
      if (retry.current?.controller === abort) retry.current = null;
    }
  }
  const input = (
    id: string,
    label: string,
    type = 'text',
    options: Record<string, string | number> = {},
  ) => (
    <div className="pg-ctrl" key={id}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input"
        type={type}
        value={id === 'pg-max-tokens' && !checked('pg-max-tokens-chosen') ? String(defaultMaxOutput.maxOutputTokens ?? '') : str(id)}
        disabled={!!unavailable(id)}
        aria-invalid={numberErrors[id] ? true : undefined}
        aria-describedby={[unavailable(id) ? `${id}-reason` : '', numberErrors[id] ? `${id}-error` : '', frozenResponses ? 'pg-frozen-settings' : ''].filter(Boolean).join(' ') || undefined}
        onChange={(e) => { if (!numericControls[id]) update(id, e.target.value); }}
        onInput={(e) => {
          if (!numericControls[id]) return;
          const { value } = e.currentTarget;
          const badInput = e.currentTarget.validity.badInput;
          update(id, value);
          setBadNumbers((previous) => ({ ...previous, [id]: badInput }));
        }}
        {...options}
        {...numericControls[id]}
      />
      {numberErrors[id] && <span id={`${id}-error`} className="form-error">{numberErrors[id]}</span>}
      {unavailable(id) && <span id={`${id}-reason`} className="pg-hint">{unavailable(id)}</span>}
    </div>
  );
  const toggle = (id: string, label: string, disabled = false) => (
    <div className="pg-option" key={id}>
      <label className="pg-opt">
        <input
          id={id}
          type="checkbox"
          checked={!unavailable(id) && checked(id)}
          disabled={disabled || !!unavailable(id)}
          aria-describedby={unavailable(id) ? `${id}-reason` : undefined}
          onChange={(e) => update(id, e.target.checked)}
        />
        <span>{label}</span>
      </label>
      {unavailable(id) && <span id={`${id}-reason`} className="pg-hint">{unavailable(id)}</span>}
    </div>
  );
  function chooseExample(id: string) {
    const ex = examples.find((item) => item.id === id);
    if (!ex) return;
    invalidate(true);
    setState((s) => {
      const fields = {
        ...s.fields,
        'example-select': id,
        'example-modified': false,
        ...exampleFields(ex),
      };
      writePreference('tokedex-playground', fields);
      return { ...s, fields };
    });
  }
  const loadedExample = examples.find((example) => example.id === fields['example-select']);
  const exampleStatus = loadedExample
    ? Object.entries(exampleFields(loadedExample)).every(([id, value]) => fields[id] === value)
      ? loadedExample.label : `Custom · based on ${loadedExample.label}`
    : 'Custom';
  function selectCommand() {
    const output = document.getElementById('test-output');
    if (!output) return;
    output.focus();
    const range = document.createRange();
    range.selectNodeContents(output);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  return (
    <div id="page-playground" className="page">
      <PageHead title="Playground">
        Test a request through your gateway. Copy the matching command from the cURL tab.
      </PageHead>
      <ScopeBanner />
      {userManagement && <PlaygroundKeyPicker />}
      <div className="pg-hint" id="pg-model-status" role="status">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => setModelRefresh((revision) => revision + 1)}
        >
          Refresh models
        </button>{' '}
        {userManagement && inferenceKey !== '' && !keyReady
          ? held?.selected?.source === 'session'
            ? mintFailed
              ? 'A new playground key could not be made. Paste an API key above, or try again.'
              : 'Getting a new playground key…'
            : 'This key is expired or refused. Choose another key above.'
          : discovery.status === 'error'
          ? `Could not load public models: ${discovery.error}`
          : inferenceKey === ''
            ? !mayMint
              ? 'Paste an API key above.'
              : mintFailed
                ? 'Paste an API key above, or try again.'
                : 'Getting a key ready…'
            : !discoverySettled
            ? 'Loading public models…'
            : discovery.status === 'success' && discovery.models.length === 0
              ? <NoModelsYet />
            : !listed && model
              ? 'This ID is not listed for this API. It may be disabled, unavailable, or incompatible.'
              : suggestions.length === 0
                ? 'No public models are listed for this API.'
                : 'Choices reflect public discovery for this API.'}
        {modelNotice && <span className="pg-model-notice"> {modelNotice}</span>}
        {availabilityNotice !== null && <span className="pg-model-notice"> {availabilityNotice}</span>}
        {discoverySettled && !listed && model && (
          <label className="pg-opt">
            <input
              type="checkbox"
              checked={directAddress === address}
              onChange={(event) =>
                setDirectAddress(event.target.checked ? address : '')
              }
            />
            Use this ID directly (unlisted models still require gateway
            authorization)
          </label>
        )}
      </div>
      <div className="pg-workspace">
        <form
          id="test-call-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
        >
          <div className="pg-layout">
            <div className="pg-main">
              <div className="pg-header">
                <div className="pg-header-fields">
                  <div className="pg-field">
                    <label htmlFor="test-endpoint">API</label>
                    <div className="select">
                      <select
                        id="test-endpoint"
                        className="input"
                        value={endpoint}
                        onChange={(e) =>
                          update('test-endpoint', e.target.value)
                        }
                      >
                        <option value="chat">Chat Completions</option>
                        <option value="responses">Responses</option>
                        <option value="messages">Anthropic Messages</option>
                      </select>
                    </div>
                  </div>
                  {/* Focusing the model is the person taking it over: a model
                      chosen for them is not replaced under their typing. */}
                  <div className="pg-field pg-field-model" onFocusCapture={() => { picked.current = true; }}>
                    <label htmlFor="test-model">Model</label>
                    <ModelCombo
                      value={str('test-model')}
                      options={suggestions}
                      onChange={(v) => update('test-model', v)}
                    />
                  </div>
                  <div className="pg-field">
                    <label htmlFor="pg-provider">Provider</label>
                    <div className="select">
                      <select
                        id="pg-provider"
                        className={`input${providerHint.warn ? ' input-warn' : ''}`}
                        value={str('pg-provider')}
                        aria-describedby="pg-provider-hint"
                        onChange={(e) => update('pg-provider', e.target.value)}
                      >
                        <option value="">Any provider</option>
                        {providerOptions.map((option) => (
                          <option key={option.id} value={option.id}>
                            {option.name}{option.status === 'connected' ? '' : option.status === 'off' ? ' · turned off' : ' · not configured'}
                          </option>
                        ))}
                        {str('pg-provider') !== '' && !providerOptions.some((option) => option.id === str('pg-provider')) && (
                          <option value={str('pg-provider')}>{str('pg-provider')}</option>
                        )}
                      </select>
                    </div>
                  </div>
                  <div className="pg-field">
                    <label htmlFor="example-select">Load example</label>
                    <div className="select">
                      <select
                        id="example-select"
                        className="input"
                        value={str('example-select')}
                        aria-describedby="pg-example-help pg-example-status"
                        onChange={(e) => chooseExample(e.target.value)}
                      >
                        <option value="" disabled>Choose an example…</option>
                        {examples.map((ex) => (
                          <option key={ex.id} value={ex.id}>
                            {ex.label}{str('example-select') === ex.id && checked('example-modified') ? ' (modified)' : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>
                <p id="pg-provider-hint" className={`pg-hint${providerHint.warn ? ' pg-hint-warn' : ''}`}>{providerHint.text}</p>
                <div className="pg-example-description">
                  <span id="pg-example-status" role="status">{exampleStatus}</span>
                  <span id="pg-example-help" className="pg-hint">Loads prompt and feature settings; keeps the model and other parameters.</span>
                  {loadedExample?.id === 'reasoning' && <span className="pg-hint">Use a reasoning-capable model.</span>}
                </div>
                <div className="pg-header-opts">
                  {toggle('test-stream', 'stream')}
                  <div className="pg-option">
                    <label className="pg-opt">
                      <input
                        type="checkbox"
                        checked={conversation}
                        onChange={(e) => {
                          invalidate(true);
                          setState((s) => {
                            const fields = { ...s.fields, 'example-modified': true };
                            writePreference('tokedex-playground', fields);
                            return { ...s, conversation: e.target.checked, fields };
                          });
                        }}
                      />
                      <span>conversation</span>
                    </label>
                  </div>
                  {toggle('pg-auto-run', 'Auto-run tools')}
                </div>
              </div>
              <div className="pg-system">
                <p className="pg-hint">Changing API starts a fresh conversation. History is never converted between APIs.</p>
                {frozenResponses && <p id="pg-frozen-settings" className="pg-hint" role="status">
                  This continuation reuses the original request’s settings. Setting edits apply to the next fresh request; use New conversation to apply them now.
                </p>}
                <label htmlFor="pg-system">System</label>
                <textarea
                  id="pg-system"
                  aria-describedby={frozenResponses ? 'pg-frozen-settings' : undefined}
                  rows={2}
                  value={str('pg-system')}
                  onChange={(e) => update('pg-system', e.target.value)}
                  placeholder="System prompt (optional): instructions that set the assistant’s behavior…"
                />
              </div>
              <div className="pg-prompt">
                <textarea
                  id="test-prompt"
                  aria-label="Prompt"
                  required
                  rows={3}
                  value={str('test-prompt')}
                  onChange={(e) => update('test-prompt', e.target.value)}
                  placeholder="Write a prompt…"
                />
                <div className="pg-prompt-foot">
                  {!pending.length && numericFeedback}
                  {((conversation && endpoint === 'chat') || !!state.responses || !!state.messages) && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => invalidate(true)}
                    >
                      New conversation
                    </button>
                  )}
                  <button
                    id="sendBtn"
                    type="submit"
                    className="btn btn-primary push-end"
                    disabled={running || !!pending.length || !modelReady || !!invalidNumber || budgetHolds}
                    aria-describedby={invalidNumber ? 'pg-validation-summary' : undefined}
                  >
                    Send
                  </button>
                </div>
              </div>
              {(conversation || !!pending.length) && (
                <div className="conversation-thread">
                  {(conversation && endpoint === 'chat' ? thread : []).map((turn, i) => (
                    <div key={i} className={`turn turn-${turn.role}`}>
                      <div className="turn-role">{turn.role}</div>
                      <TurnContent role={turn.role} text={[turn.content ?? '', turn.tool_calls?.length ? client.formatToolCalls(turn.tool_calls) : ''].filter(Boolean).join('\n\n')} />
                    </div>
                  ))}
                  {conversation && endpoint === 'responses' && state.responses && [...state.responses.input, ...state.responses.output].filter((item) => (item as { type?: string }).type !== 'reasoning').map((item, i) => {
                    const turn = item as { role?: string; type?: string; content?: unknown; output?: string };
                    const role = turn.type === 'function_call_output' ? 'tool' : turn.role ?? 'assistant';
                    return <div key={i} className={`turn turn-${role}`}>
                      <div className="turn-role">{role}</div>
                      <TurnContent role={role} text={turn.output ?? (typeof turn.content === 'string' ? turn.content : client.parseResponsesText({ output: [item] }))} />
                    </div>;
                  })}
                  {conversation && endpoint === 'messages' && state.messages && [...state.messages.input, { role: 'assistant', content: state.messages.output }].map((turn, i) => (
                    <div key={i} className={`turn turn-${turn.role}`}>
                      <div className="turn-role">{turn.role}</div>
                      <TurnContent role={turn.role} text={typeof turn.content === 'string' ? turn.content : [turn.content.map((block) => {
                        const part = block as { type: string; text?: string; content?: string };
                        return part.type === 'text' ? part.text : part.type === 'tool_result' ? part.content : '';
                      }).join(''), client.formatToolCalls(client.extractMessagesToolCalls(turn.content))].filter(Boolean).join('\n\n')} />
                    </div>
                  ))}
                  {!!pending.length && (
                    <div className="tool-responder">
                      <div className="tool-responder-title">
                        Respond with tool results
                      </div>
                      {pending.map((call) => (
                        <div key={call.id} className="tool-call-row">
                          <span className="tool-call-name">
                            {call.function.name}
                          </span>
                          <pre>{call.function.arguments}</pre>
                          <textarea
                            aria-label={`Result for ${call.function.name}`}
                            className="input tool-result-input"
                            value={results[call.id] ?? client.autoToolResultContent(call)}
                            onChange={(e) =>
                              setResults({
                                ...resultValues.current,
                                [call.id]: e.target.value,
                              }, displayedResultGeneration)
                            }
                          />
                        </div>
                      ))}
                      <button
                        type="button"
                        className="btn btn-primary tool-send-results"
                        disabled={!modelReady || running || !!invalidNumber || budgetHolds}
                        aria-describedby={numericFeedback ? 'pg-validation-summary' : undefined}
                        onClick={() => void run(true)}
                      >
                        Send tool results
                      </button>
                      {numericFeedback}
                    </div>
                  )}
                </div>
              )}
              <div className="pg-response">
                <div className="pg-response-head">
                  <div className="pg-response-route">
                    <span className="pg-response-label">Response</span>
                    <span
                      role="status"
                      className={`msg ${execution.status === 'error' ? 'error' : ''}`}
                    >
                      {execution.status === 'idle'
                        ? ''
                        : execution.status === 'aborted'
                          ? 'Stopped'
                          : execution.message}
                    </span>
                    <span className="auto-run-note">
                      {execution.status === 'success' ? execution.note : ''}
                    </span>
                    {execution.status === 'success' && execution.served !== undefined && (
                      <span className="pg-served">
                        Served by <strong>{providerOptions.find((option) => option.id === execution.served)?.name ?? execution.served}</strong> · from the <span className="mono">x-tokedex-provider</span> response header
                      </span>
                    )}
                    {running && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        onClick={stopRun}
                      >
                        Stop
                      </button>
                    )}
                    {/* The run is a session, found by the trajectory id the playground sent. */}
                    {state.trace && (um === null || um.can('usage.read') || um.canInstallWide('traces.read')) && (
                      <Link
                        className="pg-trace-link"
                        href={{
                          pathname: '/observability/',
                          query: um === null ? { q: state.trace } : { view: 'sessions', q: state.trace },
                        }}
                      >
                        View trace in Observability →
                      </Link>
                    )}
                  </div>
                  <Tabs
                    id={responseTabs}
                    label="Response views"
                    values={responseViews}
                    active={tab}
                    onChange={setTab}
                  />
                </div>
                {responseViews.map((view, index) => <div
                  key={view}
                  className="pg-response-body output-wrap"
                  role="tabpanel"
                  id={`${responseTabs}-${index}-panel`}
                  aria-labelledby={`${responseTabs}-${index}-tab`}
                  hidden={tab !== view}
                  tabIndex={0}
                >
                  {tab === view && <>
                  {tab === 'Response' && state.text !== '' && (
                    <CopyButton key={state.text} text={state.text} className="copy-btn" label="Copy as Markdown" />
                  )}
                  {tab === 'Response' && <Markdown id="test-output" className="pg-markdown" text={state.text} />}
                  {tab === 'cURL' && inferenceKey !== null && (
                    <p className="field-hint">Playground uses the selected key here. In your shell, set <code>TOKEDEX_API_KEY</code> to your own <a className="doc-link" href="/api-keys/">API key</a>. The command leaves out the Playground key.</p>
                  )}
                  {tab === 'cURL' && preview && (
                    <CopyButton
                      key={curl}
                      text={curl}
                      className="copy-btn"
                      failureAction={<button type="button" className="link-button" onClick={selectCommand}>Select command</button>}
                    />
                  )}
                  {tab !== 'Response' && <pre id="test-output" tabIndex={tab === 'cURL' ? -1 : undefined} aria-label={tab === 'cURL' ? 'cURL command' : undefined}>
                    {tab === 'cURL'
                      ? <HighlightedCode text={curl} language="shell" />
                      : JSON.stringify(state.raw, null, 2)}
                  </pre>}
                  </>}
                </div>)}
              </div>
            </div>
            <aside className="pg-side">
              <div className="pg-advanced">
                <section className="pg-panel">
                  <div className="pg-panel-title">Parameters</div>
                  <div className="pg-grid">
                    {input('pg-temperature', 'Temperature', 'number', {
                      min: 0,
                      max: 2,
                      step: 0.1,
                      placeholder: '0–2',
                    })}
                    {input('pg-top-p', 'Top P', 'number', {
                      min: 0,
                      max: 1,
                      step: 0.05,
                      placeholder: '0–1',
                    })}
                    {input('pg-max-tokens', 'Max output', 'number', {
                      min: 1,
                      step: 1,
                      placeholder: defaultMaxOutput.spent ? 'Budget spent' : 'e.g. 512',
                    })}
                    {defaultMaxOutput.nearlySpent && (
                      <p id="pg-budget-note" className="pg-hint pg-hint-warn" role="status">
                        {defaultMaxOutput.spent
                          ? "Today's playground budget is spent: Send is off until it resets."
                          : `Today's playground budget is nearly spent: replies are limited to ${defaultMaxOutput.maxOutputTokens} tokens.`}
                      </p>
                    )}
                    {input('pg-seed', 'Seed', 'number', {
                      step: 1,
                      placeholder: 'optional',
                    })}
                    <div className="pg-ctrl">
                      <label htmlFor="pg-reasoning-effort">Reasoning</label>
                      <select
                        id="pg-reasoning-effort"
                        className="input"
                        value={str('pg-reasoning-effort')}
                        onChange={(e) =>
                          update('pg-reasoning-effort', e.target.value)
                        }
                      >
                        <option value="">Default</option>
                        {['low', 'medium', 'high'].map((v) => (
                          <option key={v}>{v}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <p id="pg-task-type-reason" className="pg-hint">Task type: general. All APIs use general task routing.</p>
                  <div className="pg-feature-controls">
                    {toggle('pg-json', 'JSON mode')}
                    <div className="pg-dependent-controls">
                      {toggle('pg-tool', 'Tool call')}
                      <div className="pg-dependent-setting">{toggle('pg-parallel', 'Parallel tools')}</div>
                    </div>
                    <div className="pg-dependent-controls">
                      {toggle('pg-logprobs', 'Logprobs')}
                      <div className="pg-dependent-setting">{input('pg-top-logprobs', 'Top logprobs', 'number')}</div>
                    </div>
                  </div>
                  {str('pg-schema') && (
                    <div className="pg-ctrl">
                      <label htmlFor="pg-schema">Structured-output schema (example)</label>
                      <textarea id="pg-schema" className="input" readOnly value={str('pg-schema')} disabled={!checked('pg-json')} />
                      <span className="pg-hint">{schemaError || 'This schema applies only while JSON mode is enabled.'}</span>
                    </div>
                  )}
                </section>
                <section className="pg-panel">
                  <div className="pg-panel-title">Tracing</div>
                  <div className="pg-toggles">
                    {toggle('pg-trace', 'Trace')}
                    {toggle(
                      'pg-capture-text',
                      'Text capture',
                      capture === false,
                    )}
                  </div>
                  {capture === false && (
                    <span className="pg-hint">
                      Server-side text capture is off. Set{' '}
                      <code>TOKEDEX_OBSERVABILITY_TEXT_CAPTURE=1</code> in the
                      gateway environment and restart the gateway. Then opt in
                      on each individual request with this checkbox. Text is
                      never captured automatically.
                    </span>
                  )}
                  <div className="pg-grid">
                    {input('pg-project-id', 'Project id', 'text', {
                      list: 'pg-project-list',
                    })}
                    <datalist id="pg-project-list">
                      {projects.map((p) => (
                        <option key={p}>{p}</option>
                      ))}
                    </datalist>
                    {input('pg-project-name', 'Project name')}
                  </div>
                  {input('pg-tags', 'Tags')}
                  {input('pg-trajectory-id', 'Trajectory')}
                  {toggle(
                    'pg-new-trajectory',
                    'New trajectory each run',
                    conversation,
                  )}
                  {conversation && (
                    <span className="pg-hint">
                      Conversation: thread shares one trajectory — turns appear
                      as spans of one trace.
                    </span>
                  )}
                </section>
                <section className="pg-panel">
                  <div className="pg-panel-title">Preview</div>
                  <pre className="pg-preview-body">
                    {preview
                      ? JSON.stringify(
                          {
                            headers: preview.headers,
                            body: JSON.parse(preview.body ?? '{}'),
                          },
                          null,
                          2,
                        )
                      : curl}
                  </pre>
                </section>
              </div>
            </aside>
          </div>
        </form>
      </div>
    </div>
  );
}

/** A conversation turn: what the person and the model wrote, as Markdown; tool and system text as it is. */
function TurnContent({ role, text }: { role: string; text: string }) {
  return role === 'user' || role === 'assistant'
    ? <Markdown className="turn-content" text={text} />
    : <div className="turn-content">{text}</div>;
}
