// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import { entityName } from '../../../src/user-management/shared.js';
import type { AttributionEntityRef } from '../../../src/observability-dto.js';
import { CopyButton } from './copy-button.js';

/**
 * A key, person or container by the name a report resolved for it. Once it
 * is gone the row still says what it was ("Deleted key · 01JAB…"), muted,
 * with the id to copy into the audit log.
 */
export function EntityName({ id, entity, kind, copyable = false }: { id: string; entity: AttributionEntityRef | undefined; kind: string; copyable?: boolean }) {
  const view = entityName(id, entity, kind);
  return (
    <span className="row" title={id}>
      <span className={view.deleted ? 'muted' : undefined}>{view.text}</span>
      {view.state !== 'active' && view.state !== 'deleted' && view.state !== 'unknown' && <span className="chip chip-neutral">{view.state}</span>}
      {copyable && <CopyButton text={id} label="Copy id" className="btn btn-ghost" />}
    </span>
  );
}
