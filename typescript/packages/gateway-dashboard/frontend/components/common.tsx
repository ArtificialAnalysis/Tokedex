// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { ALL_WORKSPACES, DEFAULT_WORKSPACE_ID } from '../../src/user-management/workspaces.js';
import { Icon } from './nav-icon.js';
import { useWorkspaceScope } from './user-management/workspace-scope.js';

export function readPreference<T>(name: string, fallback: T): T {
  try {
    const value = localStorage.getItem(name);
    return value ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
}
export function writePreference(name: string, value: unknown) {
  try {
    localStorage.setItem(name, JSON.stringify(value));
  } catch {
    /* Private browsing remains usable. */
  }
}
type PageWorkspaceContext = 'shared' | 'shared-and-selected' | 'gateway' | { readonly id: string };
type PageTitleProps = { title: string; workspaceContext?: PageWorkspaceContext | undefined };

/** A dashboard title follows the sidebar workspace unless the page has its own scope. */
export function PageTitle({ title, workspaceContext }: PageTitleProps) {
  const scope = useWorkspaceScope();
  const heading = <h2>{title}</h2>;
  if (scope === null) return heading;

  const id = typeof workspaceContext === 'object' ? workspaceContext.id : scope.id;
  const name = id === ALL_WORKSPACES ? 'All workspaces'
    : id === scope.workspace?.id ? scope.name
    : id === DEFAULT_WORKSPACE_ID ? scope.data.names.get(id) || scope.data.flags.defaultName
    : id === null ? undefined : scope.data.names.get(id);
  const shared = workspaceContext === 'shared' || workspaceContext === 'shared-and-selected';
  const chip = shared
    ? `Shared by all workspaces${workspaceContext === 'shared-and-selected' && id !== ALL_WORKSPACES && name ? ` · showing ${name}` : ''}`
    : workspaceContext === 'gateway' ? 'Gateway-wide' : name;
  const tone = shared || workspaceContext === 'gateway' ? 'chip-neutral' : id === ALL_WORKSPACES ? 'chip-org' : 'chip-scope';
  return chip ? (
    <div className="page-head-title">
      {heading}
      <span className={`chip ${tone}`}>{chip}</span>
    </div>
  ) : heading;
}

export function PageHead({
  title,
  children,
  actions,
  workspaceContext,
}: PageTitleProps & {
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="page-head">
      <div>
        <PageTitle title={title} workspaceContext={workspaceContext} />
        <p role="status" aria-live="polite">
          {children}
        </p>
      </div>
      <div className="page-head-actions toolbar">{actions}</div>
    </div>
  );
}
export function Empty({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <h4>{title}</h4>
      <p>{children}</p>
    </div>
  );
}
export function ErrorMessage({
  error,
  retry,
}: {
  error: string;
  retry?: () => void;
}) {
  return error ? (
    <div className="obs-banner danger" role="alert">
      {error}
      {retry && (
        <button className="btn btn-ghost" onClick={retry}>
          Retry
        </button>
      )}
    </div>
  ) : null;
}
export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}
export function Tabs({
  id,
  label,
  values,
  active,
  onChange,
  icons,
  className,
}: {
  /** Opt in to the matching `${id}-${index}-panel` relationship. */
  id?: string;
  label?: string;
  values: readonly string[];
  active: string;
  onChange: (v: string) => void;
  /** A decorative mark before a tab's label, by its value. */
  icons?: Readonly<Record<string, ReactNode>>;
  className?: string;
}) {
  return (
    <div className={className === undefined ? 'tab-bar' : `tab-bar ${className}`} role="tablist" aria-label={label}>
      {values.map((value, index) => (
        <button
          type="button"
          role="tab"
          id={id ? `${id}-${index}-tab` : undefined}
          aria-controls={id ? `${id}-${index}-panel` : undefined}
          aria-selected={value === active}
          // With no tab active (a choice made elsewhere), the first stays reachable by Tab.
          tabIndex={value === active || (index === 0 && !values.includes(active)) ? 0 : -1}
          className={`tab ${value === active ? 'active' : ''}`}
          key={value}
          onClick={() => onChange(value)}
          onKeyDown={(event) => {
            const next = event.key === 'ArrowRight' ? (index + 1) % values.length
              : event.key === 'ArrowLeft' ? (index + values.length - 1) % values.length
              : event.key === 'Home' ? 0
              : event.key === 'End' ? values.length - 1 : -1;
            if (next < 0) return;
            event.preventDefault();
            onChange(values[next]!);
            event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
          }}
        >
          {icons?.[value]}
          {value}
        </button>
      ))}
    </div>
  );
}
export function Stats({
  values,
}: {
  values: readonly (readonly [string, ReactNode])[];
}) {
  return (
    <div className="stat-grid">
      {values.map(([name, value]) => (
        <div className="stat-tile" key={name}>
          <span className="stat-label">{name}</span>
          <span className="stat-value">{value}</span>
        </div>
      ))}
    </div>
  );
}
export function Loading() {
  return (
    <div role="status" aria-label="Loading">
      <div className="stat-grid">
        {[1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="stat-tile skeleton">
            <span className="skeleton-bar" />
            <span className="skeleton-bar" />
          </div>
        ))}
      </div>
      <div className="card empty">Loading…</div>
    </div>
  );
}
// Every open dialog, innermost last. Only the innermost answers Escape and
// traps Tab, and the one beneath it is inert while it is open, so a confirm
// opened from a drawer never lets focus fall back into the drawer.
const openDialogs: HTMLElement[] = [];

/**
 * The one focus trap every dialog uses (drawers, modals): the page behind is
 * inert, Escape closes, Tab wraps inside, and focus returns where it was.
 * `initialFocus` picks the element focused on open; the first form field,
 * then the first button, otherwise.
 */
export function useDialogFocusTrap(
  ref: RefObject<HTMLElement | null>,
  onClose: () => void,
  initialFocus = '.drawer-body input, .drawer-body textarea, .drawer-body select, .modal-body input, .modal-body textarea, .modal-body select',
) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const element = ref.current;
    const previous = document.activeElement as HTMLElement | null;
    const main = document.querySelector<HTMLElement>('.dashboard-content');
    const below = openDialogs.at(-1);
    if (element) openDialogs.push(element);
    if (main) main.inert = true;
    if (below) below.inert = true;
    (
      element?.querySelector<HTMLElement>(initialFocus) ??
      element?.querySelector<HTMLElement>('button')
    )?.focus();
    const key = (e: KeyboardEvent) => {
      if (element && openDialogs.at(-1) !== element) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close.current();
      }
      if (e.key !== 'Tab') return;
      const items = Array.from(
        element?.querySelectorAll<HTMLElement>(
          'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"], summary',
        ) ?? [],
      ).filter((el) => el.getClientRects().length);
      const first = items[0],
        last = items.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('keydown', key);
      const index = element ? openDialogs.lastIndexOf(element) : -1;
      if (index >= 0) openDialogs.splice(index, 1);
      if (below) below.inert = false;
      if (main && openDialogs.length === 0) main.inert = false;
      previous?.focus();
    };
  }, []);
}

export function Drawer({
  title,
  headerIcon,
  subtitle,
  children,
  footer,
  onClose,
  wide = false,
  className = '',
  initialFocus,
}: {
  title: string;
  headerIcon?: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  wide?: boolean;
  /** More classes for the drawer, such as `drawer-narrow`. */
  className?: string;
  /** Details drawers may focus an action before their lower settings fields. */
  initialFocus?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useDialogFocusTrap(ref, onClose, initialFocus);
  useEffect(() => {
    const oldOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = oldOverflow;
    };
  }, []);
  if (typeof document === 'undefined') return null;
  return createPortal(
    <>
      <div className="drawer-backdrop" onClick={onClose} />
      <div
        ref={ref}
        className={['drawer', wide ? 'drawer-wide' : '', className].filter(Boolean).join(' ')}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
      >
        <header className="drawer-head">
          {headerIcon}
          <div>
            <h3 id={id}>{title}</h3>
            <p>{subtitle}</p>
          </div>
          <button
            className="btn btn-ghost drawer-close"
            aria-label="Close drawer"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="drawer-body">{children}</div>
        {footer && <footer className="drawer-foot">{footer}</footer>}
      </div>
    </>,
    document.getElementById('app-root')!,
  );
}
/** Save a blob as a file, without a navigation that would drop the session. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
export function ExportMenu({
  filename,
  content,
}: {
  filename: string;
  /** Built on click, not on render: exports serialise every loaded row. */
  content: () => { csv: string; json: string };
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('click', outside);
    return () => document.removeEventListener('click', outside);
  }, [open]);
  const download = (csv: boolean) => {
    const built = content();
    const text = csv ? built.csv : built.json;
    saveBlob(
      new Blob([text], { type: csv ? 'text/csv' : 'application/json' }),
      filename + (csv ? '.csv' : '.json'),
    );
    setOpen(false);
  };
  return (
    <div
      ref={ref}
      className="col-menu-wrap"
      onKeyDown={(e) => {
        if (e.key === 'Escape') setOpen(false);
      }}
    >
      <button
        className="btn btn-secondary"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        Export
      </button>
      {open && (
        <div className="col-menu">
          <button className="btn btn-ghost" onClick={() => download(true)}>
            CSV
          </button>
          <button className="btn btn-ghost" onClick={() => download(false)}>
            JSON
          </button>
        </div>
      )}
    </div>
  );
}
