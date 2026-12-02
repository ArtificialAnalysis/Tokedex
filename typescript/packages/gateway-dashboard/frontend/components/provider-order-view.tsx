/** @jsxRuntime automatic @jsxImportSource react */
// One API format's provider order, as a model's details show it and as its
// editor changes it: each provider in the order a request tries it, with its
// catalogue list price, the price the default order sorts by. A reader who
// may change the order drags a provider by its handle, in the details or in
// the editor. From the keyboard, Space or Enter on a handle picks the
// provider up, the up and down arrow keys move it, Space or Enter drops it
// and Escape puts it back; a screen reader hears each new position.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { ProviderStatus, providerPriceLine } from './model-provider-cells.js';
import {
  DEFAULT_ORDER_LABEL, OPERATOR_ORDER_LABEL, isDefaultProviderOrder, liveProviderOrderDrafts, moveProvider, sameProviderOrder, shownProviderOrder, unsavedProviderOrders,
  type DormantProviderOrder, type ModelProviderRouting, type ProviderOrderChange, type ProviderOrderDraft, type ProviderOrderEntry, type ProviderOrderGroup,
} from './model-providers.js';
import { apiFormatLabel } from './models-inventory.js';
import { Icon } from './nav-icon.js';
import { ProviderOrderControls, dormantOrderNote } from './provider-order-controls.js';

/** Text with each Tokedex request header it names set in code type. */
export function HeaderNames({ text }: { text: string }) {
  return <>{text.split(/(x-tokedex-provider(?:-order)?)/u).map((part, index) => index % 2 === 1 ? <span key={index} className="mono">{part}</span> : part)}</>;
}

/** A provider's catalogue list price, the price the default order sorts by. */
export function catalogueListPrice(price: ProviderOrderEntry['price'], declaredPrices = false): string {
  if (declaredPrices) return price === undefined ? 'No declared price' : `Declared price · ${providerPriceLine(price)}`;
  return price === undefined ? 'No catalogue list price' : `Catalogue list price: ${providerPriceLine(price)}`;
}

/** Lets a list's providers be dragged into a new order; absent for a reader who changes nothing. */
export interface ProviderOrderDrag {
  /** Takes the list's new order. */
  readonly onOrder: (order: readonly string[]) => void;
  /** Shows the handles without letting them move anything, while the page is busy. */
  readonly disabled?: boolean | undefined;
}

/** A step in moving a provider from the keyboard or by dragging it. */
export type ProviderMoveStep = 'picked' | 'moved' | 'dropped' | 'cancelled';

/** What a screen reader hears as a provider moves: where it now is in its API format's order. */
export function providerMoveAnnouncement(step: ProviderMoveStep, name: string, index: number, count: number, api: string): string {
  const position = `position ${index + 1} of ${count} on ${api}`;
  switch (step) {
    case 'picked': return `Picked up ${name} at ${position}.`;
    case 'moved': return `${name} moved to ${position}.`;
    case 'dropped': return `${name} dropped at ${position}.`;
    case 'cancelled': return `Move cancelled. ${name} is back at ${position}.`;
  }
}

/** How a handle moves its provider from the keyboard, which each handle is described by. */
export const PROVIDER_DRAG_INSTRUCTIONS = 'Press Space or Enter to pick up the provider, the up and down arrow keys to move it, and Space or Enter to drop it. Escape cancels the move.';

const DRAG_TYPE = 'application/x-tokedex-provider';

/**
 * One API format's providers as an ordered list. With `drag`, and more than
 * one provider, each row has a handle: the row drags to a new place, and the
 * handle moves it from the keyboard.
 */
function ProviderOrderRows({ api, order, nameOf, drag, children }: {
  api: string;
  order: readonly string[];
  nameOf: (id: string) => string;
  drag: ProviderOrderDrag | undefined;
  /** A row's content after its handle. */
  children: (id: string, index: number) => ReactNode;
}) {
  // The row being dragged, and the row it would land on.
  const [dragging, setDragging] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  // The provider picked up from the keyboard, and the order it was picked up from.
  const [picked, setPicked] = useState<{ readonly id: string; readonly from: readonly string[] } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const handles = useRef(new Map<string, HTMLButtonElement>());
  const instructions = useId();
  const movable = drag !== undefined && order.length > 1;
  const active = movable && drag.disabled !== true;
  // React moves a row's element to reorder it, which takes the focus off its handle: give it back.
  useEffect(() => {
    const handle = picked === null ? undefined : handles.current.get(picked.id);
    if (handle !== undefined && document.activeElement !== handle) handle.focus();
  }, [order, picked]);
  const announce = (step: ProviderMoveStep, id: string, index: number) => setAnnouncement(providerMoveAnnouncement(step, nameOf(id), index, order.length, api));
  const endDrag = () => {
    setDragging(null);
    setOver(null);
  };
  const drop = () => {
    if (drag !== undefined && dragging !== null && over !== null && over !== dragging) {
      drag.onOrder(moveProvider(order, dragging, over));
      announce('moved', order[dragging]!, over);
    }
    endDrag();
  };
  const onKey = (event: KeyboardEvent<HTMLButtonElement>, id: string, index: number) => {
    if (!active) return;
    const holding = picked?.id === id;
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (holding) announce('dropped', id, index);
      else announce('picked', id, index);
      setPicked(holding ? null : { id, from: order });
    } else if (holding && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      const to = index + (event.key === 'ArrowUp' ? -1 : 1);
      if (to < 0 || to >= order.length) return;
      drag.onOrder(moveProvider(order, index, to));
      announce('moved', id, to);
    } else if (holding && event.key === 'Escape') {
      // Escape puts the provider back and leaves the drawer open.
      event.preventDefault();
      event.stopPropagation();
      drag.onOrder(picked.from);
      setPicked(null);
      announce('cancelled', id, picked.from.indexOf(id));
    }
  };
  const rowClass = (id: string, index: number): string | undefined => {
    const classes: string[] = [];
    if (active) classes.push('models-provider-order-draggable');
    if (dragging === index) classes.push('models-provider-order-dragging');
    // Where the dragged row would land: above a row it moves up to, below one it moves down to.
    if (dragging !== null && over === index && over !== dragging) classes.push(over < dragging ? 'models-provider-order-drop-before' : 'models-provider-order-drop-after');
    if (picked?.id === id) classes.push('models-provider-order-picked');
    return classes.length === 0 ? undefined : classes.join(' ');
  };
  return <>
    <ol className="models-provider-order"
      onDragOver={dragging === null ? undefined : (event) => { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; }}
      onDrop={dragging === null ? undefined : (event) => { event.preventDefault(); drop(); }}>
      {order.map((id, index) => <li key={id} className={rowClass(id, index)} draggable={active ? true : undefined}
        onDragStart={active ? (event) => {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData(DRAG_TYPE, id);
          setPicked(null);
          setDragging(index);
          setOver(index);
        } : undefined}
        onDragOver={dragging === null ? undefined : () => { if (over !== index) setOver(index); }}
        onDragEnd={dragging === null ? undefined : endDrag}>
        {movable && <button type="button" className="btn btn-ghost models-provider-order-handle" aria-label={`Drag ${nameOf(id)} on ${api}`} aria-describedby={instructions}
          disabled={!active}
          ref={(element) => { if (element === null) handles.current.delete(id); else handles.current.set(id, element); }}
          onKeyDown={(event) => onKey(event, id, index)}
          // Tabbing away drops a provider picked up; a blur with nowhere to go is React moving the row.
          onBlur={(event) => { if (picked?.id === id && event.relatedTarget !== null) { setPicked(null); announce('dropped', id, index); } }}>
          <Icon name="grip" />
        </button>}
        {children(id, index)}
      </li>)}
    </ol>
    {movable && <span id={instructions} className="sr-only">{PROVIDER_DRAG_INSTRUCTIONS}</span>}
    {movable && <span className="sr-only" aria-live="polite">{announcement}</span>}
  </>;
}

/**
 * One API format's providers in order, with who set the order, each
 * provider's price and its status where the page shows it. With `drag`, a
 * reader who may change the order drags its providers into `order`, which is
 * labelled as it would save.
 */
export function ProviderOrderView({ group, place, order, drag }: {
  group: ProviderOrderGroup;
  place: string | null;
  /** The order to show in place of the saved one: a draft dragged here. */
  order?: readonly string[] | undefined;
  drag?: ProviderOrderDrag | undefined;
}) {
  const api = apiFormatLabel(group.clientDialectId);
  const saved = group.providers.map((provider) => provider.id);
  const shown = order ?? saved;
  const custom = sameProviderOrder(shown, saved) ? group.setBy === 'operator' : !isDefaultProviderOrder(group, shown);
  const entry = (id: string) => group.providers.find((provider) => provider.id === id);
  return <section className="models-provider-order-api" aria-label={`${api} provider order`}>
    <div className="models-route-heading"><h5>{api}</h5><span className="muted models-row-note">{custom ? OPERATOR_ORDER_LABEL : DEFAULT_ORDER_LABEL}</span></div>
    <ProviderOrderRows api={api} order={shown} nameOf={(id) => entry(id)?.name ?? id} drag={drag}>{(id, index) => {
      const provider = entry(id);
      return <>
        <span className="mono">{index + 1}</span>
        <span className="models-provider-order-name"><span>{provider?.name ?? id}</span><span className="muted models-row-note">{catalogueListPrice(provider?.price, group.declaredPrices)}</span></span>
        {provider !== undefined && <ProviderStatus status={provider.status} place={place} />}
      </>;
    }}</ProviderOrderRows>
  </section>;
}

/**
 * A model's provider orders in its details, with the drafts dragged there.
 * Once one differs from what is saved, Save and Cancel take the place of the
 * editor and of the resets of orders it does not list, so one change is
 * pending at a time; otherwise they are offered as before.
 */
export function ProviderOrderBoard({ routing, dormant = [], place, drafts, locked, saving, error, onDraft, onSave, onCancel, onChange, onReset }: {
  routing: ModelProviderRouting;
  /** The provider orders saved for the model that the editor does not list. */
  dormant?: readonly DormantProviderOrder[] | undefined;
  place: string | null;
  drafts: Readonly<Record<string, ProviderOrderDraft>>;
  /** The page is busy: the handles show but move nothing. */
  locked: boolean;
  saving: boolean;
  /** Why the last save failed, or empty. */
  error: string;
  /** Takes an order dragged on an API format; absent for a reader who changes nothing. */
  onDraft?: ((group: ProviderOrderGroup, order: readonly string[]) => void) | undefined;
  onSave: () => void;
  onCancel: () => void;
  /** Opens the editor; absent for a reader who changes nothing. */
  onChange?: (() => void) | undefined;
  /** Clears one provider order the editor does not list; absent for a reader who changes nothing. */
  onReset?: ((order: DormantProviderOrder) => Promise<void>) | undefined;
}) {
  const unsaved = onDraft === undefined ? [] : unsavedProviderOrders(routing.orders, drafts);
  return <>
    {routing.orders.map((group) => <ProviderOrderView key={group.sourceGroupId} group={group} place={place}
      order={shownProviderOrder(group, Object.hasOwn(drafts, group.sourceGroupId) ? drafts[group.sourceGroupId] : undefined)}
      drag={onDraft === undefined ? undefined : { onOrder: (order) => onDraft(group, order), disabled: locked || saving }} />)}
    {unsaved.length > 0
      ? <div className="models-provider-order-save" role="group" aria-label="Unsaved provider order">
        <p className="muted models-row-note">Not saved yet. Once saved, the new order applies in every workspace.</p>
        <div className="models-provider-order-actions">
          <button type="button" className="btn btn-primary" disabled={locked || saving} onClick={onSave}>{saving ? 'Saving…' : 'Save'}</button>
          <button type="button" className="btn btn-secondary" disabled={saving} onClick={onCancel}>Cancel</button>
        </div>
      </div>
      : <ProviderOrderControls routing={routing} dormant={dormant} onChange={onChange} onReset={onReset} />}
    {error !== '' && <p className="models-row-note" role="alert">{error}</p>}
  </>;
}

/**
 * A model's provider orders in its details. A reader who may change them
 * drags a provider to a new place in its API format's list; Save then sends
 * one edit per changed API format, as the editor does, and Cancel puts the
 * saved orders back. A saved draft stays on show until the page reads the
 * order it saved.
 */
export function ProviderOrders({ routing, dormant = [], place, locked = false, onSave, onChange, onReset }: {
  routing: ModelProviderRouting;
  /** The provider orders saved for the model that the editor does not list. */
  dormant?: readonly DormantProviderOrder[] | undefined;
  place: string | null;
  /** The page is busy: the handles show but move nothing. */
  locked?: boolean;
  /** Saves dragged orders, one edit per API format; absent for a reader who changes nothing. */
  onSave?: ((changes: readonly ProviderOrderChange[]) => Promise<void>) | undefined;
  /** Opens the editor; absent for a reader who changes nothing. */
  onChange?: (() => void) | undefined;
  /** Clears one provider order the editor does not list; absent for a reader who changes nothing. */
  onReset?: ((order: DormantProviderOrder) => Promise<void>) | undefined;
}) {
  const [drafts, setDrafts] = useState<Readonly<Record<string, ProviderOrderDraft>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  // A draft lapses once its API format's saved order changes: when the page reads the order it saved, or one saved elsewhere.
  useEffect(() => setDrafts((previous) => liveProviderOrderDrafts(routing.orders, previous)), [routing.orders]);
  const save = () => {
    if (onSave === undefined) return;
    const changes = unsavedProviderOrders(routing.orders, drafts);
    setSaving(true);
    setError('');
    void onSave(changes).then(
      () => setDrafts((previous) => Object.fromEntries(Object.entries(previous).map(([id, draft]) => [id, { ...draft, saved: true }]))),
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    ).finally(() => setSaving(false));
  };
  return <ProviderOrderBoard routing={routing} dormant={dormant} place={place} drafts={drafts} locked={locked} saving={saving} error={error}
    onDraft={onSave === undefined ? undefined : (group, order) => {
      setError('');
      setDrafts((previous) => ({ ...previous, [group.sourceGroupId]: { base: group.providers.map((provider) => provider.id), order, saved: false } }));
    }}
    onSave={save} onCancel={() => { setDrafts({}); setError(''); }} onChange={onChange} onReset={onReset} />;
}

/** One API format's place in the editor: untouched, its default order, or an order the operator set. */
export type OrderDraft = readonly string[] | null | undefined;

/** One API format's providers in the editor: each dragged by its handle or moved with ↑/↓, and Reset to default. */
export function ProviderOrderFieldset({ group, draft, onDraft }: { group: ProviderOrderGroup; draft: OrderDraft; onDraft: (draft: readonly string[] | null) => void }) {
  const current = group.providers.map((provider) => provider.id);
  // An API format reset to a default the gateway did not say keeps showing its current order until saved.
  const shown = draft === undefined ? current : draft === null ? group.defaultOrder ?? current : draft;
  // Untouched, it is the default only where no operator set it; an order listing the default exactly saves as none.
  const isDefault = draft === undefined ? group.setBy === 'catalogue' : isDefaultProviderOrder(group, draft);
  const api = apiFormatLabel(group.clientDialectId);
  const nameOf = (id: string) => group.providers.find((provider) => provider.id === id)?.name ?? id;
  const priceOf = (id: string) => catalogueListPrice(group.providers.find((provider) => provider.id === id)?.price, group.declaredPrices);
  const move = (from: number, to: number) => onDraft(moveProvider(shown, from, to));
  return <fieldset className="models-routing-choice">
    <legend>{api}</legend>
    <p className="muted models-row-note" aria-live="polite">{isDefault ? DEFAULT_ORDER_LABEL : OPERATOR_ORDER_LABEL}</p>
    <ProviderOrderRows api={api} order={shown} nameOf={nameOf} drag={{ onOrder: onDraft }}>{(id, index) => <>
      <span className="mono">{index + 1}</span>
      <span className="models-provider-order-name"><span>{nameOf(id)}</span><span className="muted models-row-note">{priceOf(id)}</span></span>
      <button type="button" className="btn btn-ghost" aria-label={`Move ${nameOf(id)} up on ${api}`} disabled={index === 0} onClick={() => move(index, index - 1)}>↑</button>
      <button type="button" className="btn btn-ghost" aria-label={`Move ${nameOf(id)} down on ${api}`} disabled={index === shown.length - 1} onClick={() => move(index, index + 1)}>↓</button>
    </>}</ProviderOrderRows>
    {draft === null && group.defaultOrder === undefined && <p className="muted models-row-note">The default order applies once you save.</p>}
    <div><button type="button" className="btn btn-secondary" aria-label={`Reset ${api} to default`} disabled={isDefault} onClick={() => onDraft(null)}>Reset to default</button></div>
  </fieldset>;
}

/** A provider order the editor cannot show, offered only to be reset when the editor saves. */
export function DormantOrderFieldset({ order, reset, onReset }: { order: DormantProviderOrder; reset: boolean; onReset: () => void }) {
  const api = apiFormatLabel(order.clientDialectId);
  return <fieldset className="models-routing-choice">
    <legend>{api}</legend>
    <p className="muted models-row-note" aria-live="polite">{reset ? 'The saved order is removed once you save.' : dormantOrderNote(order)}</p>
    <div><button type="button" className="btn btn-secondary" aria-label={`Reset ${api} to default`} disabled={reset} onClick={onReset}>Reset to default</button></div>
  </fieldset>;
}
