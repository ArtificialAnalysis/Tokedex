import { useEffect, useId, useMemo, useState } from 'react';
import type { RequestSpec } from '../../../src/client.js';
import {
  ADMIN_KEY_DEFAULT_EXPIRY,
  API_KEY_DEFAULT_EXPIRY,
  KEY_BUDGETS_INTRO,
  controlRequests,
  parseMintedKey,
  setsKeyBudgets,
  fitPresets,
  leastPreset,
  parsePermissionCatalog,
  presetReachText,
  parseUserList,
  type ExpiryChoice,
  type FittedPreset,
  type PermissionCatalogView,
} from '../../../src/user-management/shared.js';
import type { KeyType, MintedKeyView, UserView } from '../../../src/user-management/shared-dto.js';
import {
  createKeyHolders,
  createKeyOwner,
  holdsKeysIn,
  inferenceKeyRequest,
  advancedSummary,
  keyBudgetNote,
  keyWorkspaceId,
  mayCreateKey,
  parseWorkspaceFlags,
  untemplatedBudgetText,
  usdInput,
  workspaceDisclosure,
  type KeyHolderChoice,
} from '../../../src/user-management/workspaces.js';
import { Drawer, ErrorMessage, Field } from '../common.js';
import { useGateway } from '../gateway.js';
import { CopyAsCurl } from './copy-as-curl.js';
import { BudgetField } from './budget-field.js';
import { ExpiryPicker } from './expiry-picker.js';
import { useCatalogueModels, useRequiredUserManagement, type UserManagementValue } from './features.js';
import { ModelScopePicker } from './model-scope-picker.js';
import { ProviderScopePicker } from './provider-scope-picker.js';
import { displayName, firstKeyDefaults, useWorkspacesData, workspaceNameOf } from './workspaces/data.js';

/** One fitted preset's identity: a preset can be offered twice, in different places. */
function presetKey(entry: FittedPreset): string {
  return `${entry.preset.id} ${JSON.stringify(entry.scope)}`;
}

/** Whether the drawer lets its caller choose who holds an API key, a person it is offered to among them. */
function offersHolders(um: UserManagementValue, type: KeyType): boolean {
  return type === 'inference' && um.disclosure.offers && um.can('users.read');
}

/**
 * Whether a page offers to create this kind of key: only when the drawer has
 * a holder the gateway lets this caller mint for, and for an admin key or an
 * access token a preset they hold (`catalog`, null until read). A person to
 * offer it to is left out, since the button cannot wait for the people list:
 * a caller whose grants reach people but no workspace (an admin key scoped
 * to named people) could offer one, and gets no button.
 */
export function canCreateKey(um: UserManagementValue, type: KeyType, personal: boolean, catalog: PermissionCatalogView | null): boolean {
  if (type === 'management' && (catalog === null || fitPresets(um.me, catalog, personal).length === 0)) return false;
  const defaults = firstKeyDefaults(um.me, um.features);
  return createKeyHolders(um.principal.kind, personal, offersHolders(um, type)).some((kind) => kind !== 'offer' && mayCreateKey(um.me, type, personal, { kind }, defaults));
}

/**
 * Which workspace a person's own new key goes in, when they may mint one in
 * several and none of them is theirs by default: asked, never guessed, since
 * a key sent where they hold no role is refused.
 */
export function FirstKeyWorkspacePicker({ choices, value, onChange }: { choices: readonly string[]; value: string | null; onChange: (workspaceId: string) => void }) {
  const id = useId();
  const um = useRequiredUserManagement();
  const data = useWorkspacesData();
  const name = (workspaceId: string) => {
    const workspace = data.workspaces?.find((candidate) => candidate.id === workspaceId);
    return workspace === undefined ? workspaceId : displayName(workspace, data.flags);
  };
  // Named once the workspaces are read; an id stands in only for one the list cannot name.
  if (data.workspaces === null && data.error === '' && um.can('workspaces.read')) return <p className="notice">Loading your workspaces…</p>;
  return (
    <div className="field">
      <label className="field-label" htmlFor={`${id}-workspace`}>
        Workspace
      </label>
      <select id={`${id}-workspace`} className="input input-narrow" value={value ?? ''} onChange={(event) => onChange(event.target.value)}>
        <option value="" disabled>
          Choose a workspace
        </option>
        {choices.map((workspaceId) => (
          <option key={workspaceId} value={workspaceId}>
            {name(workspaceId)}
          </option>
        ))}
      </select>
      <span className="field-hint">The key is yours, held to that workspace's limits.</span>
    </div>
  );
}

/**
 * Create a key: an API key for model calls, or an admin key (a personal
 * access token when it is the person's own). The request it will send is
 * one click from a script ("Copy as curl"), and an admin key asks the person
 * to confirm it is them when the gateway wants a fresh sign-in.
 */
export function CreateKeyDrawer({
  type,
  personal,
  workspaceId,
  onClose,
  onCreated,
}: {
  type: KeyType;
  /** Inference: the key is the caller's own. Management: a personal access token. */
  personal: boolean;
  /** The workspace the page shows, which an API key goes in when its caller may mint there; else the selected one. */
  workspaceId?: string;
  onClose: () => void;
  /**
   * A secretless offer comes back without a token; its holder picks it up.
   * `note` says what of the request was not applied (a budget the gateway
   * refused after the key was made), for the page to show beside the key.
   */
  onCreated: (minted: MintedKeyView, note?: string) => void;
}) {
  const id = useId();
  const um = useRequiredUserManagement();
  const { request } = useGateway();
  const models = useCatalogueModels();
  // The workspace a person's own key goes in, when they were asked which.
  const [place, setPlace] = useState<string | null>(null);
  const defaults = firstKeyDefaults(um.me, um.features, place, workspaceId);
  const [name, setName] = useState(type === 'inference' ? 'My key' : personal ? 'My access token' : 'Automation');
  const [description, setDescription] = useState('');
  // No additional model restriction; custom models still need an explicit list.
  const [allowed, setAllowed] = useState<readonly string[] | null>(null);
  const [allowedProviders, setAllowedProviders] = useState<readonly string[] | null>(null);
  const [budgetAmount, setBudgetAmount] = useState('');
  const [budgetWindow, setBudgetWindow] = useState('month');
  const setsBudget = type === 'inference' && setsKeyBudgets(um.me);
  const [expiry, setExpiry] = useState<ExpiryChoice | null>(null);
  const [rpm, setRpm] = useState('');
  const [catalog, setCatalog] = useState<PermissionCatalogView | null>(null);
  // The presets this caller may put in the key, each where they hold it; null until read.
  const presets = useMemo(() => (catalog === null ? null : fitPresets(um.me, catalog, personal)), [catalog, um.me, personal]);
  const [choice, setChoice] = useState<string | null>(null);
  // The least it may do until another is chosen. A choice that is no longer
  // offered (a role ended since) is chosen again, never swapped for another.
  const chosen = presets === null ? undefined : choice === null ? leastPreset(presets) : presets.find((entry) => presetKey(entry) === choice);
  const [people, setPeople] = useState<readonly UserView[]>([]);
  const offers = offersHolders(um, type);
  // Only the holders the gateway lets this caller mint for, and only the
  // people it may offer a key to who may hold one where it lands.
  const may = (choice: KeyHolderChoice) => mayCreateKey(um.me, type, personal, choice, defaults);
  const kinds = createKeyHolders(um.principal.kind, personal, offers).filter((kind) => kind === 'offer' || may({ kind }));
  const offerTo = people.filter((person) => {
    const offer = { kind: 'offer', userId: person.id } as const;
    return may(offer) && holdsKeysIn(person, keyWorkspaceId(createKeyOwner(offer, um.principal.kind, defaults)!), Date.now());
  });
  const choices = kinds.filter((kind) => kind !== 'offer' || offerTo.length > 0);
  // The page's own holder (a person's own key on their account, else one nobody holds) while it is allowed.
  const preferred = um.principal.kind === 'user' && personal ? 'me' : 'nobody';
  const [holder, setHolder] = useState<KeyHolderChoice>(() => ({ kind: kinds.includes(preferred) ? preferred : (kinds.find((kind): kind is 'me' | 'nobody' => kind !== 'offer') ?? preferred) }));
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const budgetText = useMemo(() => untemplatedBudgetText(workspaceDisclosure(parseWorkspaceFlags(um.features?.workspaces), um.tier).soloWords), [um.features, um.tier]);
  useEffect(() => {
    const abort = new AbortController();
    if (type === 'management') request(controlRequests.permissions(), abort.signal).then((json) => setCatalog(parsePermissionCatalog(json)), () => undefined);
    if (offers) request(controlRequests.users({ status: 'active', limit: 200 }), abort.signal).then((json) => setPeople(parseUserList(json).data), () => undefined);
    return () => abort.abort();
  }, [request, type, offers]);
  // A person's own key, when they may mint one in several workspaces and none
  // is theirs by default: the drawer asks which, and sends nothing until then.
  const places = type === 'inference' && holder.kind === 'me' ? firstKeyDefaults(um.me, um.features, null, workspaceId)?.choose : undefined;
  // The workspaces by name: where an API key lands when nobody is asked, said so
  // no key goes somewhere silently, and where a token's presets reach.
  const workspaceData = useWorkspacesData();
  const landing = type === 'inference' && places === undefined ? createKeyOwner(holder, um.principal.kind, defaults) : undefined;
  const landsIn = landing === undefined ? null : workspaceNameOf(workspaceData, keyWorkspaceId(landing));
  const spec: RequestSpec | null = useMemo(() => {
    if (type === 'inference') return inferenceKeyRequest({ name, description, allowedModels: allowed, allowedProviders, expiry, rpm }, holder, um.principal.kind, defaults);
    if (expiry === null || name.trim() === '' || chosen === undefined) return null;
    const held = chosen.grants === undefined ? { preset: chosen.preset.id, scope: chosen.scope } : { grants: chosen.grants };
    return controlRequests.createManagementKey({ name: name.trim(), description: description.trim() || null, personal, ...held, expiry });
  }, [type, name, description, allowed, allowedProviders, expiry, rpm, holder, um.principal.kind, defaults, personal, chosen]);

  async function create() {
    if (spec === null || pending) return;
    setPending(true);
    setError('');
    try {
      const minted = parseMintedKey(await um.withStepUp(() => request(spec)));
      // The budget is the key's own, set once the key exists; if that is
      // refused, the key and its secret still stand, and the note says so.
      const limit = setsBudget && budgetAmount.trim() !== '' ? usdInput(budgetAmount) : null;
      let note: string | undefined;
      if (limit !== null) {
        try {
          await um.withStepUp(() => request(controlRequests.createBudget({ kind: 'key', id: minted.id }, budgetWindow, limit)));
        } catch (e) {
          note = keyBudgetNote(minted.name, null, { kind: 'create', window: budgetWindow, limit }, e instanceof Error ? e.message : String(e));
        }
      }
      onCreated(minted, note);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPending(false);
    }
  }

  const heading = type === 'inference' ? 'Create an API key' : personal ? 'Create an access token' : 'Create an admin key';
  return (
    <Drawer
      title={heading}
      subtitle={type === 'inference' ? 'For an app, a script or a coding tool to call models.' : 'For scripts that manage this gateway.'}
      onClose={onClose}
      footer={
        <>
          <CopyAsCurl spec={spec} />
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" disabled={spec === null || pending} onClick={() => void create()}>
            {pending ? 'Creating…' : holder.kind === 'offer' ? 'Offer the key' : 'Create key'}
          </button>
        </>
      }
    >
      <form
        className="drawer-form"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <Field label="Name">
          <input className="input" value={name} onChange={(event) => setName(event.target.value)} />
        </Field>
        <Field label="Note (optional)" hint="What it is for, or where it runs.">
          <input className="input" value={description} onChange={(event) => setDescription(event.target.value)} />
        </Field>
        {places !== undefined && <FirstKeyWorkspacePicker choices={places} value={place} onChange={setPlace} />}
        {landsIn !== null && <p className="field-hint">It goes in the {landsIn} workspace, held to its limits.</p>}
        {type === 'inference' ? (
          <>
          <ModelScopePicker models={models} value={allowed} onChange={setAllowed} />
          <ProviderScopePicker value={allowedProviders} onChange={setAllowedProviders} />
          </>
        ) : (
          <fieldset className="field">
            <legend className="field-label">What it can do</legend>
            {presets === null && <p className="notice">Loading…</p>}
            {presets?.length === 0 && <p className="notice">Nothing you hold can be put in a key.</p>}
            {presets !== null && presets.length > 0 && chosen === undefined && <p className="notice">What you chose is no longer yours to give. Choose again.</p>}
            {presets?.map((entry) => (
              <label className="option-row" key={presetKey(entry)}>
                <input type="radio" name={`${id}-preset`} checked={chosen === entry} onChange={() => setChoice(presetKey(entry))} />
                <span>
                  {entry.preset.label}
                  {/* Two presets may share a name; the id tells them apart. */}
                  {presets.some((other) => other.preset.label === entry.preset.label && other.preset.id !== entry.preset.id) && <span className="subtle"> · {entry.preset.id}</span>}
                  {entry.scope.workspaceIds !== undefined && <span className="subtle"> · {presetReachText(entry.scope, (workspaceId) => workspaceNameOf(workspaceData, workspaceId))}</span>}
                  <span className="field-hint">{entry.preset.description}</span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {type === 'inference' ? (
          // What most keys never need sits under Advanced, its choices summed up on the closed line.
          <details className="disclosure create-key-advanced">
            <summary>{advancedSummary(expiry, rpm, setsBudget ? budgetAmount : '', budgetWindow)}</summary>
            <ExpiryPicker onChange={setExpiry} initial={API_KEY_DEFAULT_EXPIRY} />
            <Field label="Requests a minute (optional)" hint="Leave empty for no limit.">
              <input className="input input-narrow" inputMode="numeric" value={rpm} onChange={(event) => setRpm(event.target.value.replace(/[^0-9]/g, ''))} />
            </Field>
            {setsBudget ? (
              <BudgetField label="Budget (optional)" hint={KEY_BUDGETS_INTRO} amount={budgetAmount} window={budgetWindow} onAmount={setBudgetAmount} onWindow={setBudgetWindow} />
            ) : (
              <p className="notice">{budgetText}</p>
            )}
          </details>
        ) : (
          <ExpiryPicker onChange={setExpiry} initial={ADMIN_KEY_DEFAULT_EXPIRY} maxLifetimeDays={personal ? 90 : null} allowNever={!personal} />
        )}
        {offers && choices.length > 1 && (
          <fieldset className="field">
            <legend className="field-label">Who holds it</legend>
            {choices.includes('me') && (
              <label className="option-row">
                <input type="radio" name={`${id}-holder`} checked={holder.kind === 'me'} onChange={() => setHolder({ kind: 'me' })} />
                <span>Me</span>
              </label>
            )}
            {choices.includes('nobody') && (
              <label className="option-row">
                <input type="radio" name={`${id}-holder`} checked={holder.kind === 'nobody'} onChange={() => setHolder({ kind: 'nobody' })} />
                <span>
                  A service or script
                  <span className="field-hint">No person holds it; you see the key once.</span>
                </span>
              </label>
            )}
            {choices.includes('offer') && (
              <label className="option-row">
                <input type="radio" name={`${id}-holder`} checked={holder.kind === 'offer'} onChange={() => setHolder({ kind: 'offer', userId: offerTo[0]?.id ?? '' })} />
                <span>
                  Offer it to a person
                  <span className="field-hint">Only they see the key, when they pick it up. Nobody else ever does.</span>
                </span>
              </label>
            )}
            {holder.kind === 'offer' && (
              <select className="input" aria-label="Person" value={holder.userId} onChange={(event) => setHolder({ kind: 'offer', userId: event.target.value })}>
                {offerTo.map((person) => (
                  <option key={person.id} value={person.id}>
                    {person.displayName} ({person.email})
                  </option>
                ))}
              </select>
            )}
          </fieldset>
        )}
        <ErrorMessage error={error} />
      </form>
    </Drawer>
  );
}
