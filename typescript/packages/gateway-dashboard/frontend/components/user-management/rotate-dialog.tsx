import { useId, useState } from 'react';
import {
  DEFAULT_ROTATION_GRACE,
  ROTATION_GRACE_PRESETS,
  controlRequests,
  formatUtc,
  keySecretsSummary,
  parseMintedKey,
  relativeTime,
  type RotationGraceChoice,
} from '../../../src/user-management/shared.js';
import type { KeyView, MintedKeyView } from '../../../src/user-management/shared-dto.js';
import { useGateway } from '../gateway.js';
import { CopyAsCurl } from './copy-as-curl.js';
import { useRequiredUserManagement } from './features.js';
import { Modal } from './modal.js';

/**
 * Rotate a key: a new secret now, and the old one working for a grace window
 * so every place that stores it can be updated. Shows when the current
 * secret was last used, which is how you know the grace can end. A previous
 * secret still in grace must be ended first, deliberately.
 */
export function RotateDialog({ keyView, onRotated, onClose }: { keyView: KeyView; onRotated: (minted: MintedKeyView & { readonly token: string }) => void; onClose: () => void }) {
  const id = useId();
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const [grace, setGrace] = useState<RotationGraceChoice>(DEFAULT_ROTATION_GRACE);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const secrets = keySecretsSummary(keyView);
  const endPrevious = secrets.grace !== null;
  const spec = controlRequests.rotateKey(keyView, grace, endPrevious);
  async function rotate() {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const minted = parseMintedKey(await um.withStepUp(() => request(spec)));
      if (minted.token === null) throw new Error('The gateway did not return the new secret.');
      onRotated({ ...minted, token: minted.token });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <Modal
      title={`Rotate ${keyView.name}`}
      subtitle="A new secret now; the current one keeps working for the grace you choose."
      onClose={onClose}
      footer={
        <>
          <CopyAsCurl spec={spec} />
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={pending}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => void rotate()} disabled={pending}>
            {pending ? 'Rotating…' : 'Rotate'}
          </button>
        </>
      }
    >
      {secrets.current !== null && (
        <p className="notice">
          The current secret (generation {secrets.current.generation}) was last used <strong>{relativeTime(secrets.current.lastUsedAt, Date.now())}</strong>.
        </p>
      )}
      {endPrevious && (
        <p className="um-banner warn" role="status">
          The previous secret (generation {secrets.grace?.generation}) still works until {formatUtc(secrets.grace?.notAfter)}; it was last used {relativeTime(secrets.grace?.lastUsedAt ?? null, Date.now())}. Rotating again ends it now.
        </p>
      )}
      <fieldset className="field">
        <legend className="field-label">Keep the current secret working for</legend>
        {ROTATION_GRACE_PRESETS.map((preset) => (
          <label className="option-row" key={preset.id}>
            <input type="radio" name={`${id}-grace`} checked={grace === preset.id} onChange={() => setGrace(preset.id)} />
            <span>
              {preset.label}
              <span className="field-hint">{preset.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
