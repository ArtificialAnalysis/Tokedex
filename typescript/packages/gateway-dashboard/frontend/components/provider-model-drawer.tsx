/** @jsxRuntime automatic @jsxImportSource react */
// Add (or edit) a model a catalogue provider serves that the catalogue does not
// list. The provider's own API and key serve it once saved.
import { useState } from 'react';
import * as client from '../../src/client.js';
import { controlRequests, estimatedCallsText, parseBudgetList, parseUnpricedUsage, shortUtcDate, unpricedOf } from '../../src/user-management/shared.js';
import { CacheRateFields, cacheRateFieldName } from './cache-rate-fields.js';
import { ErrorMessage, Field } from './common.js';
import { useGateway } from './gateway.js';
import { useAlertsUnread } from './user-management/alerts-provider.js';
import { FormDrawer, useSubmission } from './model-form.js';
import { useCapabilityRead } from './user-management/use-loaded.js';

const API_LABELS: Readonly<Record<client.ProviderHostedModelProtocol, string>> = {
  'openai.chat-completions': 'Chat Completions',
  'openai.responses': 'Responses',
  'anthropic.messages': 'Messages',
  'google.generate-content': 'Gemini GenerateContent',
  'bedrock.converse': 'Bedrock Converse',
};

/** A price as its form holds it: none yet, rates, or free. */
type PriceMode = '' | 'rates' | 'free';

export function ProviderModelDrawer({ existing, group, focusPrice = false, onClose, onSaved }: {
  existing?: client.CustomModelRow;
  group?: { readonly publicModelId: string; readonly providers: readonly string[] };
  /** Opened to set its price: the price section starts open. */
  focusPrice?: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const submission = useSubmission();
  const editing = existing !== undefined;
  const legacyUnpriced = editing && existing.price === undefined;
  const providers = useCapabilityRead(client.customModelProvidersRequest(), client.parseCustomModelProviders);
  const choices = providers.value ?? [];
  const [provider, setProvider] = useState(existing?.provider ?? '');
  const chosen = choices.find((choice) => choice.providerId === provider);
  const [protocol, setProtocol] = useState<string>(existing?.protocol ?? '');
  // A provider with one API uses it; with several, the form asks which.
  const effective = chosen === undefined ? protocol : chosen.protocols.length === 1 ? chosen.protocols[0]! : protocol;
  const [priceMode, setPriceMode] = useState<PriceMode>(existing?.price === undefined ? '' : 'free' in existing.price ? 'free' : 'rates');
  const [priceOpen, setPriceOpen] = useState(focusPrice);
  const rates = existing?.price !== undefined && 'input' in existing.price ? existing.price : undefined;
  // Budgets that refuse unpriced calls and can cover this model's calls: any but one scoped to another model.
  const budgets = useCapabilityRead(legacyUnpriced && priceMode === '' ? controlRequests.allBudgets() : null, parseBudgetList);
  const refusing = (budgets.value ?? []).filter((budget) => budget.unknownPrice === 'block'
    && (budget.target.kind !== 'model' || budget.target.id === existing?.publicModelId)).length;
  const { request } = useGateway();
  const alerts = useAlertsUnread();
  // The calls it served before it had a price, which the price set here can charge too.
  const unpriced = useCapabilityRead(editing && existing.provider !== undefined ? controlRequests.unpricedUsage() : null, parseUnpricedUsage);
  const earlier = existing?.provider === undefined || existing.upstreamModelId === undefined ? undefined : unpricedOf(unpriced.value, existing.provider, existing.upstreamModelId);
  const [priceEarlier, setPriceEarlier] = useState(true);
  const [earlierError, setEarlierError] = useState('');
  const pricing = <>
    <Field label="Price" hint={legacyUnpriced ? 'Calls are recorded with no price until you set one.' : 'Choose rates or mark this model free.'}>
      <select className="input" name="priceMode" required={!legacyUnpriced} value={priceMode} onChange={(event) => setPriceMode(event.target.value as PriceMode)}>
        <option value="" disabled={!legacyUnpriced}>{legacyUnpriced ? 'No price yet' : 'Choose pricing'}</option>
        <option value="rates">Input and output rates</option>
        <option value="free">Free</option>
      </select>
    </Field>
    {priceMode === 'rates' && <>
      <Field label="Input USD per million tokens"><input className="input" name="inputPrice" inputMode="decimal" defaultValue={rates?.input} required={!legacyUnpriced} /></Field>
      <Field label="Output USD per million tokens"><input className="input" name="outputPrice" inputMode="decimal" defaultValue={rates?.output} required={!legacyUnpriced} /></Field>
      <CacheRateFields unit="USD per million tokens" defaults={rates} />
    </>}
    {priceMode !== '' && earlier !== undefined && <label className="field">
      <span className="field-label">
        <input type="checkbox" checked={priceEarlier} onChange={(event) => setPriceEarlier(event.target.checked)} /> Also price the {earlier.calls.toLocaleString('en-US')} earlier call{earlier.calls === 1 ? '' : 's'} with no price
      </span>
      <span className="field-hint">
        {earlier.firstSeenAt === null ? 'They are' : `Made since ${shortUtcDate(new Date(earlier.firstSeenAt))}, they are`} charged to the days they were made, at this price.
        {estimatedCallsText(earlier.estimatedCalls, 'present')}
      </span>
    </label>}
  </>;
  return (
    <FormDrawer
      title={editing ? 'Edit model from a provider' : group === undefined ? 'Add a model from a provider' : 'Add a provider'}
      subtitle={editing ? 'It keeps serving: saving changes what the next request uses.' : "It serves as soon as you save, through the provider's own API and key."}
      submitLabel={editing ? 'Save changes' : group === undefined ? 'Add model' : 'Add provider'}
      submitDisabled={providers.loading}
      submission={submission}
      onClose={onClose}
      onSubmit={(form) => {
        const value = (name: string) => String(form.get(name) ?? '');
        void submission.submit(() => {
          if (chosen?.unavailableReason !== undefined) throw new Error(chosen.unavailableReason);
          const declaration: client.ProviderModelForm = {
            publicModelId: value('publicModelId'),
            provider,
            upstreamModelId: value('upstreamModelId'),
            // The API it is served on, kept if the provider later adds another.
            protocol: effective,
            inputs: (['image', 'file'] as const).filter((input) => form.get(`input-${input}`) === 'on'),
            ...(priceMode === 'free' ? { price: { free: true as const } } : priceMode === 'rates' ? { price: { input: value('inputPrice'), output: value('outputPrice'),
                  ...Object.fromEntries(client.CACHE_RATES.map((rate) => [rate, value(cacheRateFieldName(rate))])) } } : {}),
            ...(!editing && group === undefined && form.get('listed') !== 'on' ? { listed: false } : {}),
          };
          return editing ? client.replaceProviderModelRequest(declaration, existing) : client.addProviderModelRequest(declaration);
        }, () => {
          // Its earlier calls are priced at the price just saved, only when it is still the same provider model.
          // A price can clear the Alerts badge's count of models with no price.
          if (priceMode !== '') alerts.refresh();
          if (earlier === undefined || !priceEarlier || priceMode === '' || provider !== earlier.provider || value('upstreamModelId') !== earlier.model) {
            onSaved();
            return;
          }
          setEarlierError('');
          void request(controlRequests.repriceUnpriced(earlier.provider, earlier.model, false)).then(() => onSaved(), (error: unknown) => {
            setEarlierError(`The price is saved, but its earlier calls were not priced (${error instanceof Error ? error.message : String(error)}). Price them from Pricing.`);
          });
        });
      }}
    >
      <ErrorMessage error={providers.error} retry={providers.reload} />
      <ErrorMessage error={earlierError} />
      <Field label="Provider" hint="A provider with a connected key. Providers a model can't be added from yet are shown with the reason.">
        <select className="input" name="provider" required disabled={editing} value={provider} onChange={(event) => { setProvider(event.target.value); setProtocol(''); }}>
          <option value="">{providers.loading ? 'Loading providers…' : 'Choose a provider'}</option>
          {/* An edit keeps its provider selectable while the list loads, or if the list no longer names it. */}
          {existing?.provider !== undefined && !choices.some((choice) => choice.providerId === existing.provider) && <option value={existing.provider}>{existing.provider}</option>}
          {choices.map((choice) => <option key={choice.providerId} value={choice.providerId} disabled={group?.providers.includes(choice.providerId) === true || (choice.unavailableReason !== undefined && choice.providerId !== existing?.provider)}>
            {choice.label}{group?.providers.includes(choice.providerId) === true ? ' — already added' : choice.unavailableReason === undefined ? '' : ' — unavailable'}
          </option>)}
        </select>
      </Field>
      {chosen?.unavailableReason !== undefined && <p className="notice" role="status">{chosen.unavailableReason}</p>}
      {!providers.loading && choices.some((choice) => choice.unavailableReason !== undefined) && <details className="models-advanced">
        <summary>Why some providers are unavailable</summary>
        <ul>{choices.filter((choice) => choice.unavailableReason !== undefined).map((choice) => <li key={choice.providerId}>{choice.unavailableReason}</li>)}</ul>
      </details>}
      <Field label="Provider model ID" hint="The ID the provider gives the model, sent to it unchanged.">
        <input className="input mono" name="upstreamModelId" defaultValue={existing?.upstreamModelId} required />
      </Field>
      <Field label="Gateway model ID" hint="The model ID clients send to this gateway. Use the same ID to add a provider to an existing model.">
        <input className="input mono" name="publicModelId" defaultValue={existing?.publicModelId ?? group?.publicModelId} readOnly={editing || group !== undefined} required />
      </Field>
      {chosen !== undefined && chosen.protocols.length > 1 && <Field label="Provider API" hint={`${chosen.label} serves more than one API. The gateway calls the model on the one you choose, and translates calls on the others to it.`}>
        <select className="input" name="protocol" required value={protocol} onChange={(event) => setProtocol(event.target.value)}>
          <option value="">Choose the API</option>
          {chosen.protocols.map((value) => <option key={value} value={value}>{API_LABELS[value]}</option>)}
        </select>
      </Field>}
      <fieldset className="field">
        <legend className="field-label">Inputs</legend>
        <span className="field-hint">Text and function tools always. Tick what else the model accepts.</span>
        <label><input type="checkbox" name="input-image" defaultChecked={existing?.inputs?.includes('image') ?? false} /> Images</label>
        <label><input type="checkbox" name="input-file" defaultChecked={existing?.inputs?.includes('file') ?? false} /> Files</label>
      </fieldset>
      {legacyUnpriced ? <details className="models-advanced" open={priceOpen} onToggle={(event) => setPriceOpen(event.currentTarget.open)}>
        <summary>Price (optional)</summary>
        {pricing}
      </details> : pricing}
      {priceMode === '' && refusing > 0 && <p className="notice" role="status">
        {refusing === 1 ? 'A budget that covers' : `${refusing} budgets that cover`} some or all of its calls {refusing === 1 ? 'refuses' : 'refuse'} calls with no price: those calls are refused until it has one, here or as a price override.
      </p>}
      {!editing && group === undefined && <label className="field">
        <span className="field-label">
          <input type="checkbox" name="listed" defaultChecked /> Show in model list
        </span>
        <span className="field-hint">Hiding a model from /v1/models does not stop requests to its ID.</span>
      </label>}
    </FormDrawer>
  );
}
