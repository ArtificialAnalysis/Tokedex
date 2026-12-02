// The first-key flow: one click from "I have a gateway" to a key in Claude
// Code. The key calls reviewed models, including ones added later; custom
// models need an explicit key or inherited policy list. It never expires
// unless the caller's workspace bounds it: its key preview says
// so before the mint (`firstKeyDefaults` decides where), so a contractor is
// never refused. A person who mints keys of their own in several workspaces,
// none of them theirs by default, picks one first.

import { useId, useState } from 'react';
import { controlRequests, firstKeyDraft, firstKeyMode, parseMintedKey, type SnippetId } from '../../../src/user-management/shared.js';
import type { MintedKeyView } from '../../../src/user-management/shared-dto.js';
import { firstKeyPreview, firstKeyShapeFromPreview, firstKeyTermsText, mayCreateKey, parseKeyPreview } from '../../../src/user-management/workspaces.js';
import { useGateway } from '../gateway.js';
import { CreateKeyDrawer, FirstKeyWorkspacePicker } from './create-key-drawer.js';
import { useRequiredUserManagement } from './features.js';
import { SecretRevealModal } from './secret-reveal-modal.js';
import { firstKeyDefaults } from './workspaces/data.js';

export function FirstKeyFlow({
  label = 'Use with Claude Code',
  snippet = 'claude-code',
  onMinted,
  primary = true,
  workspaceId,
}: {
  label?: string;
  snippet?: SnippetId;
  onMinted?: (minted: MintedKeyView) => void;
  primary?: boolean;
  /** The workspace the page shows, which the key goes in when its caller may mint there; else the selected one. */
  workspaceId?: string;
}) {
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const termsId = useId();
  const [minted, setMinted] = useState<(MintedKeyView & { readonly token: string }) | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [custom, setCustom] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  // What the custom drawer could not do after minting (a budget it could not set), said beside the flow.
  const [note, setNote] = useState('');
  const mode = um.me === null ? null : firstKeyMode(um.me);
  // Asked of the defaults alone, so the choice stays offered once made.
  const unchosen = firstKeyDefaults(um.me, um.features, null, workspaceId);
  const places = unchosen?.choose;
  if (mode === 'none' || places?.length === 0) {
    return <p className="notice">Keys here are issued by an administrator. Ask one for a key, and it will be waiting for you under Account.</p>;
  }
  // A person's first key lands where they may mint one (`firstKeyDefaults`),
  // or where they choose among several: if the gateway would refuse it even
  // so, they make it in a workspace that lets them.
  if (um.me !== null && !mayCreateKey(um.me, 'inference', true, { kind: um.me.kind === 'user' ? 'me' : 'nobody' }, unchosen)) {
    return <p className="notice">Create your key in a workspace you work in: open it under Workspaces.</p>;
  }
  const template = unchosen?.template;
  async function mint() {
    if (pending) return;
    const defaults = firstKeyDefaults(um.me, um.features, chosen, workspaceId);
    // Nobody's default and not chosen yet: nothing is minted until it is.
    if (defaults?.choose !== undefined) return;
    setPending(true);
    setError('');
    try {
      const owner = defaults?.owner;
      // A person's bounds, from the preview of the workspace their key is
      // minted in, which is authorized as the mint is: a refusal, or a
      // preview that cannot be read, stops the flow with its reason before
      // anything is minted.
      const preview = owner === undefined ? null : firstKeyPreview(owner);
      const shape = preview === null ? undefined : firstKeyShapeFromPreview(parseKeyPreview(await request(preview)));
      const spec = controlRequests.createInferenceKey(firstKeyDraft({
        name: snippet === 'claude-code' ? 'Claude Code' : 'My first key',
        now: Date.now(),
        ...(owner === undefined ? {} : { owner }),
        ...(defaults?.template === undefined ? {} : { extension: { templateId: defaults.template.id } }),
        ...(shape === undefined ? {} : { shape }),
      }));
      const created = parseMintedKey(await request(spec));
      if (created.token === null) {
        setError('The key was created as an offer; pick it up under Account → Personal keys.');
        return;
      }
      setMinted({ ...created, token: created.token });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }
  return (
    <>
      {places !== undefined && <FirstKeyWorkspacePicker choices={places} value={chosen} onChange={setChosen} />}
      <span className="row">
        {/* The one-click key alone carries its template's budget; say so beside it, before it is made. */}
        <button
          type="button"
          className={primary ? 'btn btn-primary' : 'btn btn-secondary'}
          disabled={pending || mode === null || (places !== undefined && chosen === null)}
          aria-describedby={template === undefined ? undefined : termsId}
          onClick={() => void mint()}
        >
          {pending ? 'Creating…' : label}
        </button>
        {template !== undefined && (
          <span className="field-hint" id={termsId}>
            {firstKeyTermsText(template)}
          </span>
        )}
        <button type="button" className="btn btn-ghost" onClick={() => setCustom(true)}>
          Choose models and expiry
        </button>
      </span>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {note && (
        <p className="um-banner warn" role="status">
          {note}
        </p>
      )}
      {custom && (
        <CreateKeyDrawer
          type="inference"
          personal
          {...(workspaceId === undefined ? {} : { workspaceId })}
          onClose={() => setCustom(false)}
          onCreated={(created, failed) => {
            setCustom(false);
            setNote(failed ?? '');
            if (created.token !== null) setMinted({ ...created, token: created.token });
            else onMinted?.(created);
          }}
        />
      )}
      {minted !== null && (
        <SecretRevealModal
          minted={minted}
          initialSnippet={snippet}
          onDone={() => {
            const done = minted;
            setMinted(null);
            onMinted?.(done);
          }}
        />
      )}
    </>
  );
}
