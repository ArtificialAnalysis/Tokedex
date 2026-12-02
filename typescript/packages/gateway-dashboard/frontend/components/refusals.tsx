// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// A request the gateway refused before any provider call, as the
// Observability and Usage pages show it: its status and code, the API it came
// in on, the key it presented and what to do about it, rather than an empty
// model and token report.

import type { ReactNode } from 'react';
import * as client from '../../src/client.js';
import { refusalGuide, type FixKey, type FixReader } from '../../src/failure-guide.js';
import type { AttributionDirectoryView, CallSummary, SpanDetail, TraceSummary } from '../../src/observability-dto.js';
import { Empty } from './common.js';
import { WhatToDo } from './failure-help.js';
import { EntityName } from './user-management/entity-name.js';

/** The trace list's name cell for a refused trace: its reason, or its title until the reason is read. */
export function RefusedTraceName({ trace, refusal }: { trace: TraceSummary; refusal: CallSummary | undefined }) {
  return (
    <>
      <span className="chip chip-err">refused</span> {client.refusalReason(refusal?.error) ?? (trace.title || trace.id)}
    </>
  );
}

/**
 * The key a refusal is attributed to, by name: the call list carries it with
 * user management on. Until that is read, where it cannot be, or for a
 * refusal recorded without attribution, the span's own label or hash; a
 * request refused without a key it could authenticate names none.
 */
export function RefusalKey({ span, call, directory }: { span: SpanDetail; call: CallSummary | undefined; directory: AttributionDirectoryView | undefined }) {
  if (call !== undefined && call.keyId !== null) return <EntityName id={call.keyId} entity={directory?.keys[call.keyId]} kind="key" />;
  return <>{span.keyLabel || span.keyHash || '—'}</>;
}

export interface Refusal {
  readonly span: SpanDetail;
  /** The same span from the call list, which names its key; absent until read, or where it cannot be. */
  readonly call: CallSummary | undefined;
}

/** A trace's refusals, in place of the model and tool tables they have nothing for. */
export function RefusedCard({ refusals, directory, reader, keysPending = false }: {
  refusals: readonly Refusal[];
  directory: AttributionDirectoryView | undefined;
  reader: FixReader | null;
  /** True while the call list that names the refused keys is still being read. */
  keysPending?: boolean;
}) {
  return (
    <div className="card">
      <div className="card-head">
        <h3>Refused</h3>
      </div>
      <div className="card-body stack">
        <p className="notice">The gateway refused {refusals.length === 1 ? 'this request, and no model call was recorded for it' : 'these requests, and no model call was recorded for them'}, so there is no model, tokens or text.</p>
        {refusals.map(({ span, call }) => (
          <div key={span.id} className="stack">
            <Fields
              values={[
                ...(refusals.length > 1 ? [['At', client.formatAbsoluteDate(span.startedAt)] as const] : []),
                ['HTTP status', span.error?.httpStatus],
                ['Code', span.error?.code],
                ...(span.requestedModel === undefined ? [] : [['Requested model', span.requestedModel] as const]),
                ['API', span.endpoint || null],
                ['Key', <RefusalKey span={span} call={call} directory={directory} />],
              ]}
            />
            <RefusalHelp span={span} reader={reader} fixKey={refusalFixKey(call, directory, keysPending)} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** "Refused · 404 not_found", or "Refused" while neither is known. */
export function refusalTitle(span: SpanDetail): string {
  const reason = client.refusalReason(span.error);
  return reason === null ? 'Refused' : `Refused · ${reason}`;
}

/** The key a refusal names, with what the reader may know of it: `pending` while the call list is read, null for a refusal it names no key for. */
export function refusalFixKey(call: CallSummary | undefined, directory: AttributionDirectoryView | undefined, pending: boolean): FixKey | null | 'pending' {
  if (pending) return 'pending';
  return call === undefined || call.keyId === null ? null : { id: call.keyId, entry: directory?.keys[call.keyId] };
}

/** What to do about one refusal; nothing for a code the guide has no words for. */
function RefusalHelp({ span, reader, fixKey }: { span: SpanDetail; reader: FixReader | null; fixKey: FixKey | null | 'pending' }) {
  // A reader whose permissions are not read yet is on a gateway with user management.
  const guide = refusalGuide(span.error, reader?.userManagement ?? true);
  return guide === null ? null : <WhatToDo guide={guide} reader={reader} fixKey={fixKey} />;
}

/** A refusal in the trace's span list: there was no provider request, so there is no text to capture. */
export function RefusedSpan({ span, keyName, fixKey, reader }: { span: SpanDetail; keyName: ReactNode; fixKey: FixKey | null | 'pending'; reader: FixReader | null }) {
  return (
    <div className="obs-tabpane">
      <Fields
        values={[
          ['ID', span.id],
          ['Status', refusalTitle(span)],
          ...(span.requestedModel === undefined ? [] : [['Requested model', span.requestedModel] as const]),
          ['API', span.endpoint || null],
          ['Key', keyName],
          ['Started', client.formatAbsoluteDate(span.startedAt)],
          ['Retryable', typeof span.error?.retryable === 'boolean' ? String(span.error.retryable) : null],
        ]}
      />
      <p className="notice">The gateway refused this request, and no model call was recorded for it, so it has no model, tokens, or request and response text.</p>
      <RefusalHelp span={span} reader={reader} fixKey={fixKey} />
    </div>
  );
}

/**
 * The Usage page's empty state when requests arrived and every one was
 * refused. `link` is the page's own link to them in Observability, absent
 * for a reader who cannot open it.
 */
export function RefusedOnlyUsage({ refused, link }: { refused: number; link?: ReactNode }) {
  return (
    <Empty title="No provider calls yet">
      {client.formatNumber(refused)} {refused === 1 ? 'request reached the gateway and was' : 'requests reached the gateway and were'} refused before any provider call.
      {link !== undefined && <> {link}.</>}
    </Empty>
  );
}

// The `KeyValues` list, kept here so this module needs nothing from the page that imports it.
function Fields({ values }: { values: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="kv">
      {values.map(([key, value]) => (
        <div key={key} className="contents">
          <dt>{key}</dt>
          <dd>{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}
