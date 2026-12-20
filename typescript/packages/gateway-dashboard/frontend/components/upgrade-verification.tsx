import { useEffect, useRef, useState } from 'react';
import { controlRequests, isObject, parseRelease } from '../../src/user-management/shared.js';
import { useGateway } from './gateway.js';

/** A separate /readyz might reach a different replica. Only accept the probe returned with this release. */
export function verifyGateway(reply: unknown, expected: string, launcher?: { readonly cliVersion: string }) {
  if (!isObject(reply)) return 'unavailable';
  const readiness = reply['readiness'];
  // A guided check can warn immediately. A managed reconnect must prove which gateway restarted.
  if (!launcher && readiness === 'degraded') return 'degraded';
  if (readiness !== 'ready' && readiness !== 'degraded') return 'unavailable';
  const running = parseRelease(reply);
  if (launcher && (running.launcher?.previous !== 'upgraded' || running.launcher.cliVersion !== launcher.cliVersion)) return 'unavailable';
  if (running.version !== expected) return 'version';
  if (!running.isReleaseCatalogue || running.catalogueRevision === null || !/^sha256:[a-f0-9]{64}$/u.test(running.catalogueRevision) ||
    running.catalogueRevision !== running.releaseRevision) return 'catalogue';
  return readiness === 'degraded' ? 'degraded' : 'ready';
}

type Result = ReturnType<typeof verifyGateway> | 'checking' | 'idle';

export function UpgradeVerification({ target, upgrading }: { target: string; upgrading: boolean }) {
  const { request } = useGateway();
  const active = useRef<AbortController | null>(null);
  const [result, setResult] = useState<Result>('idle');
  useEffect(() => () => active.current?.abort(), []);

  async function verify() {
    if (active.current !== null) return;
    const attempt = new AbortController();
    active.current = attempt;
    setResult('checking');
    const timer = setTimeout(() => attempt.abort(), 15_000);
    try {
      const release = await request(controlRequests.verifyRelease(), attempt.signal);
      setResult(verifyGateway(release, target));
    } catch {
      setResult('unavailable');
    } finally {
      clearTimeout(timer);
      active.current = null;
    }
  }

  return <div className="upgrade-verify">
    <div role="status">
      {result === 'checking' && 'Verifying health, gateway version and active catalogue…'}
      {result === 'version' && <>The gateway hasn’t reported {target}. Check which release is running, then try again.</>}
      {result === 'catalogue' && 'Could not confirm the active catalogue matches this release. Check the catalogue status and startup log before continuing.'}
      {result === 'degraded' && 'The gateway reports reduced service. Check the startup log before continuing.'}
      {result === 'unavailable' && 'Could not verify this gateway. It may be restarting or waiting for a catalogue review. Check the startup log and try again.'}
      {result === 'ready' && <>
        <strong>{upgrading ? 'Reconnected.' : 'Gateway ready.'}</strong>{' '}
        This replica is ready and reports {target === 'source' ? 'a source build' : target} with its matching catalogue.
        Check your settings and any catalogue change report after reloading. For a rollout, check each replica.
      </>}
    </div>
    {result === 'ready'
      ? <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>Reload dashboard</button>
      : <button type="button" className="btn btn-secondary" disabled={result === 'checking'} onClick={() => void verify()}>
        {upgrading ? 'Verify upgrade' : 'Verify gateway'}
      </button>}
  </div>;
}
