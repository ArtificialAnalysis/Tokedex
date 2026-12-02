import { useEffect, useState } from 'react';
import { controlRequests, parseKey, parseUser } from '../../../src/user-management/shared.js';
import type { RequestSpec } from '../../../src/client.js';
import { useGateway } from '../gateway.js';

type Request = (spec: RequestSpec, signal?: AbortSignal) => Promise<unknown>;

// Names already asked for, per signed-in session: a new session (another
// principal, other permissions) asks again rather than reusing what the last
// one was allowed to read.
let cache: { readonly owner: Request; readonly names: Map<string, Promise<string | null>> } | null = null;

function lookup(request: Request, kind: string, id: string): Promise<string | null> {
  if (cache === null || cache.owner !== request) cache = { owner: request, names: new Map() };
  const key = `${kind}:${id}`;
  let pending = cache.names.get(key);
  if (pending === undefined) {
    pending =
      kind === 'management_key'
        ? request(controlRequests.key('management', id)).then((json) => parseKey(json).name, () => null)
        : request(controlRequests.user(id)).then((json) => parseUser(json).displayName, () => null);
    cache.names.set(key, pending);
  }
  return pending;
}

/**
 * Who did it, by name: a management key's or a person's audit id resolved
 * through the control plane. What the reader may not read, or what no longer
 * exists, stays its id; the master key, the system and operators keep their
 * kind.
 */
export function ActorLabel({ kind, id }: { kind: string; id: string | null }) {
  const { request } = useGateway();
  const [name, setName] = useState<string | null>(null);
  const resolvable = id !== null && (kind === 'management_key' || kind === 'user');
  useEffect(() => {
    let live = true;
    setName(null);
    if (resolvable) void lookup(request, kind, id).then((found) => live && setName(found));
    return () => {
      live = false;
    };
  }, [request, kind, id]);
  if (!resolvable) return <span className="mono" title="Redacted HMAC fingerprint; never the credential or raw identity.">{kind === 'master_key' ? 'master key' : kind}</span>;
  return (
    <span title={`${kind === 'user' ? 'Person' : 'Admin key'} ${id}`}>
      {name ?? <span className="mono">{id.length > 22 ? `${id.slice(0, 20)}…` : id}</span>}
      {name !== null && <span className="subtle"> · {kind === 'user' ? 'person' : 'admin key'}</span>}
    </span>
  );
}
