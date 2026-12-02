// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// The workspace selector at the top of the sidebar, like a cloud console's
// region picker: every workspace page shows the workspace chosen here. It
// reads like the sidebar's own links: a tile, the name and a chevron. Its menu
// gives each workspace one line, and a search once there are more than fit
// (`scopeSearchable`). It takes plain props, so a test renders it as it is;
// `ScopeSelector` (`scope-selector.tsx`) connects it to the selected workspace.

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { filterScopeOptions, scopeSearchable, type ScopeOption } from '../../../src/user-management/workspaces.js';
import { Icon } from '../nav-icon.js';

function swatchClass(swatch: ScopeOption['swatch']): string {
  return swatch === 'all' ? 'ws-swatch-all' : `ws-swatch-${swatch}`;
}

function Tile({ option }: { option: ScopeOption }) {
  return (
    <span className={`scope-av ${swatchClass(option.swatch)}`} aria-hidden="true">
      {option.swatch === 'all' ? <Icon name="all-workspaces" /> : option.initial}
    </span>
  );
}

export function WorkspaceSelector({ current, options, onSelect, onNew, onManage }: { current: ScopeOption; options: readonly ScopeOption[]; onSelect: (id: string) => void; onNew?: () => void; onManage?: () => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const listId = useId();

  const aggregate = options.filter((option) => option.swatch === 'all');
  const searchable = scopeSearchable(options);
  const workspaces = searchable ? filterScopeOptions(options, query) : options.filter((option) => option.swatch !== 'all');

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    // The search takes focus as the menu opens; without one, the chosen workspace or the first does.
    // A selector list would match whichever comes first in the menu.
    if (search.current !== null) search.current.focus();
    else (root.current?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]') ?? root.current?.querySelector<HTMLElement>('[role="menuitemradio"]'))?.focus();
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  const toggle = () => {
    setQuery('');
    setOpen(!open);
  };
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const choose = (option: ScopeOption) => {
    close();
    if (option.id !== current.id) onSelect(option.id);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    // Enter in the search chooses the first workspace it found.
    if (event.key === 'Enter' && event.target === search.current) {
      event.preventDefault();
      const first = workspaces[0];
      if (first !== undefined) choose(first);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const items = [...(root.current?.querySelectorAll<HTMLElement>('.scope-menu [role^="menuitem"]') ?? [])];
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    // From the search, down is the first item and up the last.
    const next = at === -1 ? (event.key === 'ArrowDown' ? items[0] : items[items.length - 1]) : items[(at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length];
    next?.focus();
  };

  const renderOption = (option: ScopeOption) => {
    const selected = option.id === current.id;
    const title = option.hint !== undefined ? `${option.name}: ${option.hint}` : option.note !== undefined ? `${option.name} (${option.note})` : option.name;
    return (
      <button key={option.id} type="button" role="menuitemradio" aria-checked={selected} className={`scope-item ${selected ? 'selected' : ''}`} title={title} onClick={() => choose(option)}>
        <Tile option={option} />
        <span className="scope-item-name">{option.name}</span>
        {option.note !== undefined && <span className="scope-item-note">{option.note}</span>}
        {selected && <Icon name="check" className="scope-check" />}
      </button>
    );
  };

  return (
    <div className="sb-scope" ref={root} onKeyDown={onKeyDown}>
      <button
        ref={trigger}
        type="button"
        className="scope-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Workspace: ${current.name}`}
        title={`Workspace: ${current.name}`}
        onClick={toggle}
      >
        <Tile option={current} />
        <span className="scope-name">{current.name}</span>
        <Icon name="chevrons-up-down" className="scope-chev" />
      </button>
      {open && (
        <div id={menuId} className="scope-menu">
          {searchable && (
            <div className="scope-search">
              <Icon name="search" />
              <input
                ref={search}
                type="search"
                placeholder="Find a workspace"
                aria-label="Find a workspace"
                aria-controls={listId}
                autoComplete="off"
                spellCheck={false}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
          )}
          <div className="scope-menu-body" role="menu" aria-label="Choose a workspace">
            {aggregate.length > 0 && (
              <>
                <div className="scope-overview" role="group" aria-label="Organization overview">
                  {aggregate.map(renderOption)}
                </div>
                <div className="scope-sep" role="separator" />
              </>
            )}
            <div id={listId} className="scope-options" role="group" aria-label="Your workspaces">
              {workspaces.map(renderOption)}
              {searchable && workspaces.length === 0 && <p className="scope-none" role="status">No workspace matches “{query.trim()}”.</p>}
            </div>
            {(onNew !== undefined || onManage !== undefined) && (
              <>
                <div className="scope-sep" role="separator" />
                {onManage !== undefined && (
                  <button
                    type="button"
                    role="menuitem"
                    className="scope-foot"
                    onClick={() => {
                      close();
                      onManage();
                    }}
                  >
                    <span className="scope-foot-icon" aria-hidden="true"><Icon name="workspaces" /></span>
                    Manage workspaces
                  </button>
                )}
                {onNew !== undefined && (
                  <button
                    type="button"
                    role="menuitem"
                    className="scope-foot"
                    onClick={() => {
                      setOpen(false);
                      onNew();
                    }}
                  >
                    <span className="scope-foot-icon" aria-hidden="true"><Icon name="plus" /></span>
                    New workspace
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
