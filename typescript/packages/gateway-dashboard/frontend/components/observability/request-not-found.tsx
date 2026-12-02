import * as client from '../../../src/client.js';
import type { StoreStatus } from '../../../src/observability-dto.js';
import { useUserManagement } from '../user-management/features.js';

/**
 * A request looked up by its id and not found. An empty list would read as
 * "it never happened"; this says what else it can mean, with what the reader
 * can know: how far back this gateway keeps requests, when it can read that.
 */
export function RequestNotFound({ lookup, status, place = null, onRetry, onDismiss }: {
  lookup: { readonly id: string; readonly state: 'finding' | 'missing' };
  status: StoreStatus | null;
  /** The selected workspace's name, when the lookup was narrowed to it. */
  place?: string | null;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const um = useUserManagement();
  if (lookup.state === 'finding') {
    return (
      <p className="notice" role="status">
        Finding request <span className="mono">{lookup.id}</span>…
      </p>
    );
  }
  const keptSince = status?.oldestStartedAt ?? null;
  return (
    <div className="card request-not-found" role="status">
      <div className="card-head">
        <h3>
          No request <span className="mono">{lookup.id}</span> here
        </h3>
      </div>
      <div className="card-body">
        <p>It may be that:</p>
        <ul>
          <li>
            it is older than this gateway keeps
            {keptSince !== null ? `: requests are kept from ${client.formatAbsoluteDate(keptSince)}` : ''};
          </li>
          <li>it was sent with tracing turned off (<span className="mono">x-tokedex-trace: false</span>);</li>
          <li>it was sent a moment ago, and is still being written;</li>
          {place !== null && <li>it was sent in another workspace than {place}: choose that one, or All workspaces, in the sidebar;</li>}
          {um !== null && um.tier !== 'solo' && <li>it was sent with a key whose requests you cannot see;</li>}
          <li>another replica served it, and replicas without a shared database keep their own records.</li>
        </ul>
        <div className="row">
          <button type="button" className="btn btn-secondary" onClick={onRetry}>
            Look again
          </button>
          <button type="button" className="btn btn-ghost" onClick={onDismiss}>
            Dismiss
          </button>
        </div>
      </div>
    </div>
  );
}
