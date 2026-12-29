// The TypeScript SDK driver, shared by the committed cases, the catalogue
// comparisons and the gateway reference for TypeScript-only goldens.
import { inspect } from 'node:util';

import { z } from 'zod';

import type { Router, RouterNativeCallOptions } from './index.js';
import { nativeCallIds, responseId, streamError, substituteStep, type Json, type JsonObject, type ParityCase, type ParityStep } from './parity.fixtures.js';

const collect = async (events: AsyncIterable<unknown>): Promise<unknown[]> => {
  const list: unknown[] = [];
  for await (const event of events) list.push(event);
  return list;
};

/** Each operation's SDK method. A new operation must be added here before any case can name it. */
export const methods: Record<string, (router: Router, body: JsonObject, call: Record<string, unknown>) => Promise<unknown>> = {
  'responses.create': (router, body, call) => router.responses.create(body as never, call),
  'responses.stream': (router, body, call) => collect(router.responses.stream(body as never, call)),
  'messages.create': (router, body, call) => router.messages.create(body as never, call),
  'messages.stream': (router, body, call) => collect(router.messages.stream(body as never, call)),
  'messages.count_tokens': (router, body, call) => router.messages.countTokens(body as never, call),
  'chat.completions.create': (router, body, call) => router.chat.completions.create(body as never, call),
  'chat.completions.stream': (router, body, call) => collect(router.chat.completions.stream(body as never, call)),
  'generate_content.create': (router, body, call) => router.generateContent.create(body as never, call),
  'generate_content.stream': (router, body, call) => collect(router.generateContent.stream(body as never, call)),
  'responses.parse': async (router, { text: _text, ...body }, call) => {
    const { outputParsed, ...response } = await router.responses.parse({ ...body, textFormat: z.object({ ready: z.boolean() }) } as never, call);
    return { response, output_parsed: outputParsed };
  },
  'models.list': (router, _body, call) => router.models.list(call),
  'models.discover': (router, _body, call) => router.models.discover(call),
  'models.retrieve': (router, body, call) => router.models.retrieve(String(body.model), call),
  'limits.retrieve': (router, _body, call) => router.limits.retrieve(call),
  'batches.create': (router, body, call) => router.batches.create(body as never, call),
  'batches.retrieve': (router, body, call) => router.batches.retrieve(String(body.id), call),
  'batches.cancel': (router, body, call) => router.batches.cancel(String(body.id), call),
  'batches.results': async (router, body, call) => {
    const result = await router.batches.results(String(body.id), { ...call, ...(body.file === undefined ? {} : { file: body.file as never }) });
    return result.kind === 'file' ? { kind: 'file', body: await result.response.text() } : result;
  },
};

export interface Observation {
  readonly ok: boolean;
  readonly results: unknown[];
  readonly error?: { kind?: string; subkind?: string; message: string; status?: number; code?: string | number; phase?: string; issues?: { path: string }[]; projectionReport?: unknown };
  /** Everything a thrown refusal hands the caller (its message, body and cause), searched for sensitive values. */
  readonly exposed?: string;
}

type Previous = Parameters<typeof substituteStep>[1];
type Observers = Pick<RouterNativeCallOptions, 'onFidelityDecision' | 'onResponseProjectionReport' | 'onServed'>;

/** Resolve continuation markers with IDs returned by this SDK, including streamed calls. */
export async function observeStep(router: Router, step: ParityStep, previous: Previous, observers: Observers = {}) {
  const body = substituteStep(step.body, previous);
  const raw = await methods[step.operation]!(router, body, {
    ...(step.fidelity === undefined ? {} : { fidelity: step.fidelity }),
    ...(step.providers === undefined ? {} : { providers: step.providers }),
    ...(step.providerOrder === undefined ? {} : { providerOrder: step.providerOrder }),
    ...(step.headers === undefined ? {} : { headers: step.headers }),
    ...observers,
  });
  const result = JSON.parse(JSON.stringify(raw ?? null)) as Json;
  // A stream can report a refusal after the call succeeded. Keep its events for exposure checks.
  const reported = Array.isArray(result)
    ? result.map((data) => streamError({ data })).find((error) => error !== undefined) as JsonObject | undefined
    : undefined;
  const callIds = reported === undefined ? nativeCallIds(step.operation, result) : [];
  return { result, reported, callIds };
}

/** Run a case's steps through one Router, as an application would. */
export async function observe(router: Router, kase: ParityCase): Promise<Observation> {
  const results: unknown[] = [];
  let previous: Previous = {};
  try {
    for (const step of kase.steps) {
      const { result, reported, callIds } = await observeStep(router, step, previous);
      if (reported !== undefined) {
        return { ok: false, results, error: { kind: 'StreamError', message: String(reported.message ?? ''),
          ...(typeof reported.code === 'string' || typeof reported.code === 'number' ? { code: reported.code } : {}),
          ...(reported.projectionReport === undefined ? {} : { projectionReport: reported.projectionReport }) },
          // The failed stream's events are not a result, but what they exposed is searched for sensitive values.
          exposed: JSON.stringify(result) };
      }
      results.push(result);
      const id = responseId(result);
      previous = {
        ...previous,
        ...(id === undefined ? {} : { responseId: id }),
        ...(callIds[0] === undefined ? {} : { nativeCallId: callIds[0], nativeCallIds: callIds }),
        ...(step.operation.startsWith('batches.') && typeof (result as JsonObject | null)?.id === 'string' ? { batchId: (result as JsonObject).id as string } : {}),
      };
    }
    return { ok: true, results };
  } catch (thrown) {
    return refusal(thrown, results);
  }
}

/** A thrown refusal as an observation: the fields every driver compares, and everything it exposes. */
export function refusal(thrown: unknown, results: unknown[] = []): Observation {
  const error = thrown as Record<string, unknown> & Error;
  return { ok: false, results, error: {
    kind: (error.kind as string | undefined) ?? error.name, message: error.message,
    ...(typeof (error.data as { subkind?: unknown } | undefined)?.subkind === 'string' ? { subkind: (error.data as { subkind: string }).subkind } : {}),
    ...(typeof error.status === 'number' ? { status: error.status } : {}),
    ...(typeof error.code === 'string' || typeof error.code === 'number' ? { code: error.code } : {}),
    ...(typeof error.phase === 'string' ? { phase: error.phase } : {}),
    ...(Array.isArray(error.issues) ? { issues: JSON.parse(JSON.stringify(error.issues)) as { path: string }[] } : {}),
    ...projectionReportOf(error),
  }, exposed: inspect(thrown, { depth: null }) };
}

/** The fidelity report a refusal carries: an embedded error's own, or the one in a gateway error body. */
function projectionReportOf(error: Record<string, unknown>): { projectionReport?: unknown } {
  const body = error.body as Record<string, unknown> | undefined;
  const report = error.responseProjectionReport ?? body?.['x-tokedex-fidelity-v1'];
  return report === undefined ? {} : { projectionReport: JSON.parse(JSON.stringify(report)) as unknown };
}
