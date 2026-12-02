// The SDK Router as a host of the shared stream lifecycle scenarios (see the
// engine's stream-lifecycle.fixtures.ts), and the scenarios only the SDK
// has: its caller sees typed deltas rather than wire frames, and `streamTools`
// drives a model stream of its own. The workspace tests run them on the
// source Router; the package-artifact test transpiles this file and the
// shared one and runs them on the Router an installed SDK tarball exports.
// Nothing here imports at run time except node:assert and the shared file.

import type { ContinuationLeaseStore } from '@tokedex/core/ir';
import type { ReservableResponseContinuationStore } from '@tokedex/engine';
import assert from 'node:assert/strict';
import {
  chatChunk,
  chatStream,
  complete,
  counted,
  dropped,
  eventually,
  lifecycleCredentials,
  responsesStream,
  stalled,
  upstream,
  type LifecycleFixtures,
  type LifecycleHost,
  type LifecycleModel,
  type Seen,
} from '../../engine/src/serving/stream-lifecycle.fixtures.js';
import type { Router, RouterOptions, streamTools } from './router.js';
import type { ChatCompletionChunk } from './wire.js';

/** What the SDK host needs from the SDK under test. */
export interface ScenarioRuntime {
  readonly streamTools: typeof streamTools;
  readonly Router: new (options: RouterOptions) => Router;
  readonly createResponseStore: () => ReservableResponseContinuationStore;
  readonly createLeaseStore: () => ContinuationLeaseStore;
}

interface SdkStores {
  readonly responses: ReservableResponseContinuationStore;
  readonly leases: ContinuationLeaseStore;
}

const OWNER = 'lifecycle-owner';

/** The SDK Router as a lifecycle host: one Router per instance, sharing the stores it is handed. */
export function sdkLifecycleHost(runtime: ScenarioRuntime, verifyProjection?: (chunks: readonly ChatCompletionChunk[], error: unknown) => void): LifecycleHost<SdkStores> {
  return {
    ownerKey: OWNER,
    createStores: () => ({ responses: runtime.createResponseStore(), leases: runtime.createLeaseStore() }),
    instance({ fetch, credentials, stores }) {
      let failures = 0;
      const router = new runtime.Router({
        fetch,
        credentials,
        continuation: { store: stores.responses, leaseStore: stores.leases, ownerKey: OWNER },
        observer: (event) => {
          if (event.stage === 'error') failures += 1;
        },
      });
      return {
        failuresRecorded: () => failures,
        async *stream(call): AsyncGenerator<Seen, void, void> {
          const chunks: ChatCompletionChunk[] = [];
          let failure: unknown;
          try {
            if (call.dialect === 'chat') {
              for await (const chunk of router.chat.completions.stream({ model: call.model, messages: [{ role: 'user', content: call.input }] }, call.signal === undefined ? {} : { signal: call.signal })) {
                if (verifyProjection !== undefined) chunks.push(chunk);
                const choice = chunk.choices[0];
                if (choice?.delta.content) yield { kind: 'text', text: choice.delta.content };
                else if (choice?.finish_reason) yield { kind: 'completed' };
                else yield { kind: 'event' };
              }
              return;
            }
            for await (const event of router.responses.stream({
              model: call.model,
              input: call.input,
              ...(call.previousResponseId === undefined ? {} : { previous_response_id: call.previousResponseId }),
            }, call.signal === undefined ? {} : { signal: call.signal })) {
              if (event.type === 'response.output_text.delta') yield { kind: 'text', text: event.delta ?? '' };
              else if (event.type === 'response.completed' || event.type === 'response.incomplete') yield { kind: 'completed', responseId: event.response.id };
              else if (event.type === 'response.failed') yield { kind: 'error' };
              // A provider's typed error event is shown as it came; the SDK
              // reports the call's failure by throwing after it.
              else yield { kind: 'event' };
            }
          } catch (error) {
            failure = error;
            yield { kind: 'error' };
          } finally {
            verifyProjection?.(chunks, failure);
          }
        },
      };
    },
  };
}

/** Verify the omission report on the public Chat stream that hides encrypted reasoning. */
export function sdkProjectionLifecycleHost(runtime: ScenarioRuntime, outcome: 'completed' | 'failed' | 'eof'): LifecycleHost<SdkStores> {
  return sdkLifecycleHost(runtime, (chunks, error) => {
    assert.ok(!JSON.stringify(chunks).includes('invented-late-state'));
    if (outcome === 'completed') {
      assert.equal(error, undefined);
      assert.deepEqual(chunks.flatMap((chunk) => chunk['x-tokedex-fidelity-v1']?.degradations.map((item) => item.code) ?? []),
        ['provider.degradation.response.encrypted_reasoning_omitted']);
    } else {
      assert.ok(error instanceof Error);
      assert.ok(chunks.every((chunk) => chunk.choices.every((choice) => choice.finish_reason === null)));
    }
  });
}

const textOf = (chunks: readonly ChatCompletionChunk[]): string => chunks.map((chunk) => chunk.choices[0]?.delta.content ?? '').join('');

/**
 * The first deployment sends a role-only Chat frame and drops. An SDK
 * caller has seen nothing, so the call falls back and only the second
 * deployment's answer reaches it; a run's step names the attempt that
 * served it, not the one that failed.
 */
export async function chatFallsBackAfterRoleOnlyFrame(runtime: ScenarioRuntime, model: LifecycleModel): Promise<void> {
  const runServer = upstream((call, before) => before.length === 0 || call.identity === before[0]!.identity
    ? dropped(chatChunk('chatcmpl_failed', { role: 'assistant' }), 'close')
    : complete(chatStream('chatcmpl_served', ['done'])));
  const runRouter = new runtime.Router({ fetch: runServer.fetch, credentials: lifecycleCredentials(model) });
  let completed: string | undefined;
  for await (const event of runtime.streamTools(runRouter, 'go', { model: model.model, tools: [] })) {
    if (event.type === 'step.completed' || event.type === 'run.completed') {
      const response = event.type === 'step.completed' ? event.step.response : event.result.finalResponse;
      assert.equal(response.id, 'chatcmpl_served');
      assert.equal(response.model, 'fixture-upstream');
      if (event.type === 'run.completed') completed = response.id;
    }
  }
  assert.equal(completed, 'chatcmpl_served');
}

// The first deployment sends a role frame and a reasoning-only delta, then
// its connection drops; any other deployment answers in full.
const reasoningThenDrop = (drop: 'close' | 'error') => upstream((call, before) => before.length === 0 || call.identity === before[0]!.identity
  ? dropped(chatChunk('chatcmpl_failed', { role: 'assistant' }) + chatChunk('chatcmpl_failed', { reasoning_content: 'thinking' }), drop)
  : complete(chatStream('chatcmpl_served', ['from the ', 'second deployment'])));

/**
 * A typed Chat stream's caller sees the same reasoning delta, so it commits
 * the call: the dropped connection ends it on that deployment.
 */
export async function chatStreamCommitsOnReasoning(runtime: ScenarioRuntime, model: LifecycleModel): Promise<void> {
  for (const drop of ['close', 'error'] as const) {
    const server = reasoningThenDrop(drop);
    const router = new runtime.Router({ fetch: server.fetch, credentials: lifecycleCredentials(model) });
    const deltas: ChatCompletionChunk[] = [];
    await assert.rejects(async () => {
      for await (const delta of router.chat.completions.stream({ model: model.model, messages: [{ role: 'user', content: 'hi' }] })) deltas.push(delta);
    }, `a ${drop} drop ends the call`);
    assert.equal(deltas.map((delta) => delta.choices[0]?.delta.reasoning_content ?? '').join(''), 'thinking');
    assert.equal(textOf(deltas), '');
    assert.equal(server.sent.length, 1, 'a call whose caller saw reasoning never switches deployment');
  }
}

/**
 * Returning from a run's stream after its first delta gives back the stored
 * turn's reservation and closes the upstream body at once: no clock moves,
 * no lease expires, and the upstream never sends its terminal event.
 */
export async function runStreamReleasesOnReturn(runtime: ScenarioRuntime, model: LifecycleModel): Promise<void> {
  const { stores, counts } = counted({ responses: runtime.createResponseStore(), leases: runtime.createLeaseStore() });
  const server = upstream(() => stalled(responsesStream('resp_stalled', 'partial', 'open')));
  const router = new runtime.Router({
    fetch: server.fetch,
    credentials: lifecycleCredentials(model),
    continuation: { store: stores.responses, leaseStore: stores.leases, ownerKey: OWNER },
  });
  let deltas = 0;
  for await (const event of runtime.streamTools(router, 'go', { model: model.model, clientDialectId: 'openai.responses', tools: [] })) {
    if (event.type !== 'model.delta') continue;
    deltas += 1;
    assert.deepEqual(counts, { reserved: 1, released: 0, committed: 0 }, 'the turn holds its reservation while it streams');
    break;
  }
  assert.equal(deltas, 1);
  assert.deepEqual(counts, { reserved: 1, released: 1, committed: 0 }, 'returning the run released the reservation');
  assert.equal(server.sent.length, 1);
  assert.equal(server.cancelled(), 1, 'returning the run cancelled the upstream body');
}

/** Return the actual public run iterator while its model read is still pending. */
export async function runStreamReturnsBeforeChunk(runtime: ScenarioRuntime, model: LifecycleModel): Promise<void> {
  for (const overload of ['prompt', 'messages'] as const) {
    for (const cancellation of ['return-owned', 'return-with-caller-signal', 'caller-abort'] as const) {
      let body: ReadableStreamDefaultController<Uint8Array> | undefined;
      const server = upstream(() => new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }));
      const router = new runtime.Router({ fetch: server.fetch, credentials: lifecycleCredentials(model) });
      const caller = new AbortController();
      const options = cancellation === 'return-owned' ? {} : { signal: caller.signal };
      const stream = overload === 'prompt'
        ? runtime.streamTools(router, 'go', { model: model.model, tools: [] }, options)
        : runtime.streamTools(router, { model: model.model, tools: [], messages: [{ role: 'user', content: 'go' }] }, options);
      const iterator = stream[Symbol.asyncIterator]();
      assert.equal((await iterator.next()).value?.type, 'model.started');
      let readSettled = false;
      const pending = iterator.next().then((result) => { readSettled = true; return result; });
      let returned: Promise<unknown> | undefined;
      let settled = false;
      try {
        await eventually(() => server.sent.length === 1, 'the run dispatched its model call');
        if (cancellation === 'caller-abort') {
          caller.abort();
          await eventually(() => readSettled && server.cancelled() === 1, 'caller abort works without iterator return');
        }
        returned = iterator.return!().then(() => { settled = true; });
        await eventually(() => settled && server.cancelled() === 1, `${overload}, ${cancellation}: public return must settle and cancel one upstream`);
        assert.equal(caller.signal.aborted, cancellation === 'caller-abort', 'return owns cancellation, not the caller controller');
        assert.equal((await pending).value?.type, 'run.cancelled');
        assert.equal(server.sent.length, 1);
      } finally {
        // Unblock a failed proof with a complete answer, not a cancellation deadline.
        try {
          body?.enqueue(new TextEncoder().encode(chatStream('chatcmpl_cleanup', ['done'])));
          body?.close();
        } catch { /* The successful cancellation already closed the body. */ }
        await pending;
        await returned;
      }
    }
  }
}

/** The scenarios only the SDK has, by the lifecycle fixture each needs. */
export const SDK_SCENARIOS = [
  { name: 'returns a public run while its first model chunk is pending', fixture: 'fallbackChat', run: runStreamReturnsBeforeChunk },
  { name: 'a tool run falls back after a role-only frame its helper never sees', fixture: 'fallbackChat', run: chatFallsBackAfterRoleOnlyFrame },
  { name: 'commits a typed Chat stream on the reasoning its caller sees', fixture: 'fallbackChat', run: chatStreamCommitsOnReasoning },
  { name: 'releases a stored turn reservation as soon as a run stream returns', fixture: 'nativeResponses', run: runStreamReleasesOnReturn },
] as const satisfies readonly {
  readonly name: string;
  readonly fixture: keyof LifecycleFixtures;
  readonly run: (runtime: ScenarioRuntime, model: LifecycleModel) => Promise<void>;
}[];

export type SdkScenarioName = (typeof SDK_SCENARIOS)[number]['name'];

/**
 * Each scenario's model, refusing a roster any of whose fixtures the
 * catalogue lacks: a required scenario fails rather than going unrun.
 */
export function requiredScenarioModels(
  scenarios: readonly { readonly name: string; readonly fixture: keyof LifecycleFixtures }[],
  fixtures: Partial<LifecycleFixtures>,
): ReadonlyMap<string, LifecycleModel> {
  const missing = scenarios.filter((scenario) => fixtures[scenario.fixture] === undefined);
  if (missing.length > 0) {
    throw new Error(`no catalogue model for ${missing.length} required scenario(s): ${missing.map((scenario) => `"${scenario.name}" needs a ${scenario.fixture} model`).join('; ')}`);
  }
  return new Map(scenarios.map((scenario) => [scenario.name, fixtures[scenario.fixture]!]));
}
