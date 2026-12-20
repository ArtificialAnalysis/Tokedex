// The dashboard's frame: the sidebar and the theme (its icons are in
// `nav-icon.tsx`). Both shells render it, the master-key shell with user
// management off and the session shell with it on, so the chrome is one
// piece of markup.

import Link from 'next/link';
import { SidebarStatus, SESSION_STATUS, type SessionStatus } from './sidebar-status.js';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { PUBLIC_DOCUMENTATION_URL } from '../../src/documentation.js';
import { issueReportUrl } from '../../src/issue-report.js';
import { navEntryActive, type NavEntryDescriptor, type NavGroup } from '../../src/user-management/shared.js';
import { Icon, NavLinkIcon, navLinkTitle, type NavBadge } from './nav-icon.js';
import { ReleaseLine } from './release-line.js';
import type { ReleaseView } from '../../src/user-management/shared-dto.js';

type ResolvedTheme = 'light' | 'dark';
type ThemePreference = ResolvedTheme | 'system';

const THEMES = [
  { value: 'light', label: 'Light', icon: 'sun' },
  { value: 'dark', label: 'Dark', icon: 'moon' },
  { value: 'system', label: 'System', icon: 'monitor' },
] as const;

export interface ThemeState {
  readonly theme: ResolvedTheme;
  readonly preference: ThemePreference;
  readonly collapsed: boolean;
  changeTheme(next: ThemePreference): void;
  collapse(): void;
}

/** The theme preference and the collapsed sidebar, remembered per browser. */
export function useThemePreference(): ThemeState {
  const [preference, setPreference] = useState<ThemePreference>('system');
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>('light');
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    try {
      const saved = localStorage.getItem('tokedex-theme');
      if (saved === 'light' || saved === 'dark') setPreference(saved);
      setCollapsed(localStorage.getItem('tokedex-collapsed') === 'true');
    } catch {
      /* Private browsing. */
    }
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystemTheme(scheme.matches ? 'dark' : 'light');
    update();
    scheme.addEventListener('change', update);
    return () => scheme.removeEventListener('change', update);
  }, []);
  return {
    theme: preference === 'system' ? systemTheme : preference,
    preference,
    collapsed,
    changeTheme(next) {
      setPreference(next);
      try {
        localStorage.setItem('tokedex-theme', next);
      } catch {
        /* Optional preference. */
      }
    },
    collapse() {
      setCollapsed(!collapsed);
      try {
        localStorage.setItem('tokedex-collapsed', String(!collapsed));
      } catch {
        /* Optional preference. */
      }
    },
  };
}

/** Cycle the saved theme preference in the dashboard and public documentation. */
export function ThemeControl({ theme, buttonClassName }: { theme: ThemeState; buttonClassName: string }) {
  const index = THEMES.findIndex(({ value }) => value === theme.preference);
  const current = THEMES[index]!;
  const next = THEMES[(index + 1) % THEMES.length]!;
  const label = `Theme: ${current.label}. Switch to ${next.label}`;

  return (
    <button type="button" className={buttonClassName} aria-label={label} title={label}
      onClick={() => theme.changeTheme(next.value)}>
      <Icon name={current.icon} />
    </button>
  );
}

/** Who is signed in, at the foot of the sidebar: letters for a person, a key icon for a key. */
export interface FrameAccount {
  readonly href: string;
  readonly label: string;
  readonly initials: string | null;
  readonly detail?: string;
}

/**
 * The signed-in page: sidebar and main. The sidebar's `groups` come from
 * `navGroups`; `scope`, the workspace selector, sits above them. `overlays`
 * render beside the content (banners and dialogs that must stay reachable
 * while the content is inert); `account`, when there is one, sits beside the
 * theme button. `badges` puts a count on an entry, by id (`NavLinkIcon`).
 */
export function Frame({
  theme,
  entries,
  groups,
  scope,
  pathname,
  status,
  account,
  overlays,
  badges,
  release,
  upgradeReview,
  onSignOut,
  children,
}: {
  theme: ThemeState;
  /** Every entry the principal sees; Help's are drawn apart from the groups. */
  entries: readonly NavEntryDescriptor[];
  groups: readonly NavGroup[];
  scope?: ReactNode;
  pathname: string;
  status: SessionStatus;
  account?: FrameAccount;
  overlays?: ReactNode;
  badges?: Readonly<Record<string, NavBadge>> | undefined;
  upgradeReview?: ReactNode;
  /** The release and catalogue a signed-in read reported, shown at the foot of Help. */
  release?: ReleaseView | null | undefined;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const navigationId = useId();
  const [releaseMetadata, setReleaseMetadata] = useState<unknown>();
  const [reportBrowser, setReportBrowser] = useState<{ pathname: string; userAgent: string }>();
  const reportHref = issueReportUrl(releaseMetadata, reportBrowser, release?.version);
  useEffect(() => {
    setReportBrowser({ pathname: window.location.pathname, userAgent: navigator.userAgent });
  }, [pathname]);
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/version', { signal: controller.signal })
      .then(async (response) => {
        if (response.ok) {
          const metadata: unknown = await response.json();
          if (!controller.signal.aborted) setReleaseMetadata(metadata);
        }
      })
      .catch(() => { /* The draft remains usable without release metadata. */ });
    return () => controller.abort();
  }, []);
  return (
    <div id="app">
      <div id="app-root" className={`app theme-${theme.theme}`} data-collapsed={theme.collapsed}>
        {overlays}
        <div className="dashboard-content">
          <aside className="sb">
            <div className="sb-brand" title="Tokedex">
              <Link className="sb-brand-mark" href="/" aria-label="Artificial Analysis — router home">
                <svg width="22" height="22" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <path d="M14 16h2v-4h-4v4z M8 0L4 4H0v4h6l4-4h2V0z M8 8l-4 4H0v4h6l4-4h2V8z M16 8V4h-4v4z" />
                </svg>
              </Link>
              <Link className="sb-brand-name" href="/" aria-label="Tokedex home">Tokedex</Link>
              <button className="sb-icon-btn sb-collapse-btn" type="button" title={theme.collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-label={theme.collapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-expanded={!theme.collapsed} onClick={theme.collapse}>
                <Icon name="sidebar" />
              </button>
            </div>
            {scope}
            <div className="sb-scroll">
            <nav className="sb-nav" aria-label="Main navigation">
              {groups.map((group) => {
                const headingId = `${navigationId}-${group.id}`;
                return (
                  <div
                    className={group.label === null ? 'sb-nav-home' : 'sb-nav-section'}
                    key={group.id}
                    role={group.label === null ? undefined : 'group'}
                    aria-labelledby={group.label === null ? undefined : headingId}
                  >
                    {group.label !== null && (
                      <h2 className={`sb-nav-heading ${group.swatch === undefined ? '' : 'ws-heading'}`} id={headingId}>
                        {group.swatch !== undefined && <span className={`ws-swatch ws-swatch-${group.swatch}`} aria-hidden="true" />}
                        <span>{group.label}</span>
                      </h2>
                    )}
                    {group.entries.map((entry) => {
                      const badge = badges?.[entry.id];
                      const name = navLinkTitle(entry.label, badge);
                      return (
                        <Link
                          className={`sb-link ${navEntryActive(entry, pathname) ? 'active' : ''}`}
                          href={entry.href}
                          key={entry.id}
                          title={name}
                          aria-label={name}
                          aria-current={navEntryActive(entry, pathname) ? 'page' : undefined}
                        >
                          <NavLinkIcon name={entry.icon} badge={badge} />
                          <span>{entry.label}</span>
                        </Link>
                      );
                    })}
                  </div>
                );
              })}
            </nav>
            <nav className="sb-help" aria-label="Help">
              <h2 className="sb-nav-heading">Help</h2>
              {entries.filter((entry) => entry.section === 'help').map((entry) => (
                <a className="sb-link" key={entry.id} href={entry.href} target="_blank" rel="noopener noreferrer" title={`${entry.label} (opens in a new tab)`} aria-label={entry.label}>
                  <span className="sb-link-icon"><Icon name={entry.icon} /></span>
                  <span>{entry.label}</span>
                </a>
              ))}
              <a className="sb-link" href={PUBLIC_DOCUMENTATION_URL} target="_blank" rel="noopener noreferrer" title="Public documentation (opens in a new tab)" aria-label="Public documentation">
                <span className="sb-link-icon"><Icon name="external" /></span>
                <span>Public documentation</span>
              </a>
              <a className="sb-link" href={reportHref} target="_blank" rel="noopener noreferrer" title="Open an issue on GitHub (opens in a new tab)" aria-label="Open an issue on GitHub">
                <span className="sb-link-icon"><Icon name="external" /></span>
                <span>Open an issue on GitHub</span>
              </a>
              {upgradeReview}
              {release != null && <ReleaseLine release={release} />}
            </nav>
            </div>
            <div className="sb-footer">
              <AccountControl account={account} pathname={pathname} status={status} onSignOut={onSignOut} />
              <ThemeControl theme={theme} buttonClassName="sb-icon-btn sb-theme-btn" />
            </div>
          </aside>
          <main className="main">{children}</main>
        </div>
      </div>
    </div>
  );
}

/** A quiet profile row; account actions appear only when it is opened. */
function AccountControl({ account, pathname, status, onSignOut }: {
  account: FrameAccount | undefined;
  pathname: string;
  status: SessionStatus;
  onSignOut: () => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const label = account?.label ?? 'Master key';
  const access = account === undefined ? 'Full access' : account.detail ?? 'Account';
  const { label: statusLabel, tone } = SESSION_STATUS[status];
  const detail = status === 'signed-in' ? access : statusLabel;

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  return (
    <div
      className="sb-account-control"
      ref={root}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}
    >
      <button
        ref={trigger}
        className={`sb-account ${open ? 'active' : ''}`}
        type="button"
        title={`${label} — ${statusLabel}`}
        aria-label={`Account: ${label}`}
        aria-describedby={`${id}-detail ${id}-status`}
        aria-expanded={open}
        aria-controls={`${id}-actions`}
        onClick={() => setOpen(!open)}
      >
        <span className="sb-avatar" aria-hidden="true">
          {account?.initials ?? <Icon name="credentials" />}
        </span>
        <span className="sb-account-details">
          <span className="sb-account-name">{label}</span>
          <span id={`${id}-detail`} className={`sb-account-detail ${tone}`} title={detail}>{detail}</span>
        </span>
      </button>
      <SidebarStatus textId={`${id}-status`} state={status} />
      {open && (
        <div id={`${id}-actions`} className="sb-account-menu" role="group" aria-label="Account actions">
          {account !== undefined && (
            <Link className="sb-account-action" href={account.href} aria-current={navEntryActive(account, pathname) ? 'page' : undefined} onClick={() => setOpen(false)}>
              <Icon name="people" />
              Your account
            </Link>
          )}
          <button className="sb-account-action" type="button" onClick={() => { setOpen(false); onSignOut(); }}>
            <Icon name="sign-out" />
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

/** The Home page's cards without user management: the nav entries that describe themselves. */
export function HomeCards({ entries }: { entries: readonly NavEntryDescriptor[] }) {
  return (
    <div className="home-grid">
      {entries
        .filter((entry) => entry.home !== undefined)
        .map((entry) => (
          <div className="home-card" key={entry.id}>
            <div className="home-card-head">
              <span className="home-card-icon">
                <Icon name={entry.icon} />
              </span>
              <h3>{entry.label}</h3>
            </div>
            <p>{entry.home?.text}</p>
            <Link href={entry.href} className="btn btn-secondary home-card-cta">
              Open {entry.label} →
            </Link>
          </div>
        ))}
    </div>
  );
}
