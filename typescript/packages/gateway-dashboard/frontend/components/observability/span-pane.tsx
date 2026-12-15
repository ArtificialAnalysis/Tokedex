import type { ReactNode } from 'react';
import * as client from '../../../src/client.js';
import type { SpanDetail } from '../../../src/observability-dto.js';
import { providerFailureGuide, type FixKey, type FixReader } from '../../../src/failure-guide.js';
import { tokenBreakdown } from '../../../src/token-breakdown.js';
import { Stats } from '../common.js';
import { OptimaAction } from '../optima-review.js';
import { useUserManagement } from '../user-management/features.js';
import { WhatToDo } from '../failure-help.js';
import { RefusedSpan } from '../refusals.js';
import { TokenBreakdownCard } from '../token-breakdown.js';
import { CopyButton } from '../user-management/copy-button.js';
import { capturedTasks } from './optima-task.js';
import { costStat } from './columns.js';
import { KeyValues, Raw } from './parts.js';

export function SpanPane({ span, keyName, fixKey, reader, moneyHidden = false }: { span: SpanDetail; keyName: ReactNode; fixKey: FixKey | null | 'pending'; reader: FixReader | null; moneyHidden?: boolean }) {
  const um = useUserManagement();
  if (client.isRefusal(span)) return <RefusedSpan span={span} keyName={keyName} fixKey={fixKey} reader={reader} />;
  const tasks = span.captureText && (um === null || um.canInstallWide('traces.read')) ? capturedTasks(span) : [];
  const guide = providerFailureGuide(span.error);
  return (
    <div className="obs-tabpane">
      <KeyValues
        values={[
          [
            'Request id',
            <span className="row" key="id">
              <span className="mono">{span.id}</span>
              <CopyButton text={span.id} label="Copy id" className="btn btn-ghost" />
            </span>,
          ],
          ['Provider', span.provider],
          ['Model', span.model],
          ['Status', span.status],
          ['API', span.endpoint],
          ['Model alias', span.agentName],
          ['Key', keyName],
          ['Started', client.formatAbsoluteDate(span.startedAt)],
          ['Finish reason', span.finishReason],
          ['Tool calls', span.toolCallNames?.join(', ') || '—'],
        ]}
      />
      <Stats values={[costStat(span, moneyHidden)]} />
      <TokenBreakdownCard breakdown={tokenBreakdown([span])} />
      {span.error && (
        <>
          <h4>Error</h4>
          <KeyValues
            values={[
              ['HTTP status', span.error.httpStatus],
              ['Code', span.error.code],
              ['Type', span.error.type],
              ['Retryable', String(span.error.retryable)],
              ['Message', span.error.message || 'Text not captured'],
            ]}
          />
          {guide !== null && <WhatToDo guide={guide} reader={reader} fixKey={null} />}
        </>
      )}
      <h4>Request summary</h4>
      <Raw value={span.requestSummary} />
      <div className="row-between">
        <h4>Request</h4>
        {tasks.length > 0 && <OptimaAction key={span.id} source="observability" tasks={tasks} span={span} />}
      </div>
      {span.request === undefined ? (
        <p>
          Text not captured. Enable server text capture and opt in on each
          request.
        </p>
      ) : (
        <Raw value={span.request} />
      )}
      <h4>Response</h4>
      {span.response === undefined ? (
        <p>Text not captured.</p>
      ) : (
        <Raw value={span.response} />
      )}
    </div>
  );
}
