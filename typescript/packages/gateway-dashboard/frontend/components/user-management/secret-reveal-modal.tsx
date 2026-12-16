import { useEffect, useId, useRef, useState } from 'react';
import * as client from '../../../src/client.js';
import { buildKeySnippets, closeReveal, revealExpiryNote, snippetModels, type KeySnippet, type SnippetId } from '../../../src/user-management/shared.js';
import type { MintedKeyView } from '../../../src/user-management/shared-dto.js';
import { Tabs } from '../common.js';
import { useGateway } from '../gateway.js';
import { HighlightedCode } from '../highlighted-code.js';
import { CopyButton } from './copy-button.js';
import { useUserManagement } from './features.js';
import { Modal } from './modal.js';
import { runChange } from './step-up.js';

type TestState = { readonly kind: 'idle' | 'running' } | { readonly kind: 'ok' | 'failed'; readonly message: string };

/**
 * "Save your new key": the one time a secret is shown. The token lives only
 * in this component's state and is dropped when it closes: never storage,
 * the URL or a log. Snippets show how to use it (only the shell line holds
 * the secret), "Test key" proves it works against this gateway now, and
 * Done unlocks once it has been copied. Closing before then asks first.
 */
export function SecretRevealModal({
  minted,
  initialSnippet = 'env',
  title = 'Save your new key',
  onDone,
}: {
  minted: MintedKeyView & { readonly token: string };
  initialSnippet?: SnippetId;
  title?: string;
  onDone: () => void;
}) {
  const id = useId();
  const um = useUserManagement();
  const { sendInference, request } = useGateway();
  const [token, setToken] = useState(minted.token);
  const [copied, setCopied] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [noteError, setNoteError] = useState('');
  // Read when Done is clicked, so a second click before the page redraws is still one save.
  const closing = useRef(false);
  const [test, setTest] = useState<TestState>({ kind: 'idle' });
  const [snippets, setSnippets] = useState<readonly KeySnippet[]>(() =>
    buildKeySnippets({ origin: window.location.origin, token: minted.token, models: { chat: null, messages: null, responses: null }, keyType: minted.type }),
  );
  const [tab, setTab] = useState<SnippetId>(initialSnippet);
  useEffect(() => {
    if (um === null) return;
    let live = true;
    // A failed read keeps the placeholder snippets; a read catalogue, even an empty one, decides each agent's model or refusal.
    // An inference key's agent setups default from what it can reach, as its Connect tab's do.
    void (minted.type === 'inference' ? um.keyCatalogue(minted.id) : um.catalogue()).then((models) => {
      if (!live) return;
      setSnippets(buildKeySnippets({ origin: window.location.origin, token, models: snippetModels(models, minted.allowedModels), catalogue: models, allowedModels: minted.allowedModels, keyType: minted.type }));
    }, () => undefined);
    return () => {
      live = false;
    };
  }, []);
  const active = snippets.find((snippet) => snippet.id === tab) ?? snippets[0];
  const expiryNote = revealExpiryNote(minted);

  async function runTest() {
    setTest({ kind: 'running' });
    try {
      if (minted.type === 'inference') {
        const response = await sendInference(client.listModelsRequest(), token);
        if (!response.ok) {
          setTest({ kind: 'failed', message: `✗ The gateway refused this key (${response.status}).` });
          return;
        }
        const models = client.parseModels(await response.json());
        setTest({ kind: 'ok', message: `✓ Works: ${models.length} model${models.length === 1 ? '' : 's'}` });
      } else {
        const response = await fetch('/control/v1/me', { headers: { Authorization: `Bearer ${token}` }, credentials: 'omit' });
        setTest(response.ok ? { kind: 'ok', message: '✓ Works: the gateway accepts this admin key' } : { kind: 'failed', message: `✗ The gateway refused this key (${response.status}).` });
      }
    } catch {
      setTest({ kind: 'failed', message: '✗ The gateway could not be reached.' });
    }
  }

  async function done() {
    if (closing.current) return;
    closing.current = true;
    setSaving(true);
    setNoteError('');
    try {
      // Changing an admin key needs a recent sign-in, which may have lapsed
      // while the key was written down; asking again lets a retry succeed.
      await closeReveal((spec) => runChange(um, () => request(spec)), minted, note, {
        keepOpen(message) {
          setConfirmClose(false);
          setNoteError(message);
        },
        close() {
          setToken('');
          onDone();
        },
      });
    } finally {
      closing.current = false;
      setSaving(false);
    }
  }

  return (
    <>
      <Modal
        title={title}
        subtitle={minted.name}
        wide
        role="alertdialog"
        closeLabel="Close without saving"
        onClose={() => (copied ? void done() : setConfirmClose(true))}
        footer={
          <>
            <span className="notice push-start">{copied ? 'Copied. Keep it somewhere safe.' : 'Copy the key to continue.'}</span>
            <button type="button" className="btn btn-primary" disabled={!copied || saving} onClick={() => void done()}>
              {saving ? 'Saving…' : 'Done'}
            </button>
          </>
        }
      >
        <p className="secret-warning">
          This is the only time the key is shown. The gateway keeps only a one-way check of it, so it cannot be shown again: if you lose it, revoke it and create another.
        </p>
        {expiryNote !== null && <p className="notice">{expiryNote}</p>}
        <label className="field" htmlFor={`${id}-secret`}>
          <span className="field-label">Your key</span>
          <span className="secret-field">
            <input id={`${id}-secret`} className="input" readOnly value={token} onFocus={(event) => event.currentTarget.select()} spellCheck={false} />
            <CopyButton text={token} label="Copy key" className="btn btn-primary" onCopied={() => setCopied(true)} />
          </span>
        </label>
        <div className="row">
          <button type="button" className="btn btn-secondary" onClick={() => void runTest()} disabled={test.kind === 'running'}>
            {test.kind === 'running' ? 'Testing…' : 'Test key'}
          </button>
          <span className={`test-result ${test.kind === 'ok' ? 'ok' : test.kind === 'failed' ? 'err' : ''}`} role="status" aria-live="polite">
            {test.kind === 'ok' || test.kind === 'failed' ? test.message : ''}
          </span>
        </div>
        <div className="stack-tight">
          <Tabs values={snippets.map((snippet) => snippet.label)} active={active?.label ?? ''} onChange={(label) => setTab(snippets.find((snippet) => snippet.label === label)?.id ?? 'env')} />
          {active?.id === 'codex' && active.language === 'text' ? <p className="notice">{active.text}</p> : active !== undefined && (
            <div className="snippet">
              <pre aria-label={`${active.label} snippet`}><HighlightedCode text={active.text} language={active.language} /></pre>
              <CopyButton text={active.text} label={`Copy ${active.label}`} className="btn btn-ghost" onCopied={active.containsSecret ? () => setCopied(true) : undefined} />
            </div>
          )}
        </div>
        <label className="field" htmlFor={`${id}-note`}>
          <span className="field-label">Where did you store it? (optional)</span>
          <input id={`${id}-note`} className="input" placeholder="Password manager, CI secret, .env on my laptop…" value={note} onChange={(event) => setNote(event.target.value)} />
          <span className="field-hint">Saved as the key's note, never the key itself, so you know where to rotate it later.</span>
        </label>
        {noteError && (
          <p className="form-error" role="alert">
            {noteError}
          </p>
        )}
      </Modal>
      {confirmClose && (
        <Modal
          title="Close without saving?"
          role="alertdialog"
          onClose={() => setConfirmClose(false)}
          footer={
            <>
              <button type="button" className="btn btn-secondary" onClick={() => setConfirmClose(false)}>
                Keep it open
              </button>
              <button type="button" className="btn btn-danger" disabled={saving} onClick={() => void done()}>
                Close anyway
              </button>
            </>
          }
        >
          <p className="notice">You have not copied this key, and it cannot be shown again. You would have to revoke it and create another.</p>
        </Modal>
      )}
    </>
  );
}
