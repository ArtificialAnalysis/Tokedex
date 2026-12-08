// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// The sidebar's named icons, and the count a nav entry may carry beside its
// icon (unread alerts). Apart from the frame, which needs Next's router for
// its links, so a test renders them as they are.

import type { IconName } from '../../src/user-management/shared.js';

/** A nav entry's icon, or one of the dashboard's shared controls. */
type FrameIconName = IconName | 'sun' | 'moon' | 'monitor' | 'sidebar' | 'external' | 'close' | 'chevron-up' | 'chevron-down' | 'chevrons-up-down' | 'all-workspaces' | 'search' | 'eye' | 'eye-off' | 'plus' | 'check' | 'copy' | 'terminal' | 'grip' | 'warning';

/** One path per icon, by name: a nav entry and its Home card name the same icon. */
export const ICONS: Readonly<Record<FrameIconName, string>> = {
  home: 'M3 3h7v9H3z M14 3h7v5h-7z M14 12h7v9h-7z M3 16h7v5H3z',
  models: 'M9 2v6 M15 2v6 M6 8h12v4a6 6 0 0 1-12 0z M12 18v4',
  routing: 'M4 18h5a3 3 0 0 0 3-3V9a3 3 0 0 1 3-3h5 M16 2l4 4-4 4 M12 12a3 3 0 0 0 3 3h5 M16 11l4 4-4 4',
  credentials: 'M11 12l9-9 M17 5l3 3 M20 8l-2 2 M12 15a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  keys: 'M3 6h18v5a2 2 0 0 0 0 4v5H3v-5a2 2 0 0 0 0-4z M13 6v14',
  playground: 'M5 3l14 9-14 9z',
  observability: 'M3 12h4l2 6 4-14 2 8h6',
  usage: 'M6 20v-4 M12 20V10 M18 20V4',
  audit: 'M14 2H6v20h14V8z M14 2v6h6 M9 13h6 M9 17h4',
  people: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z M3 21v-1a6 6 0 0 1 12 0v1 M16 3.1a4 4 0 0 1 0 7.8 M21 21v-1a6 6 0 0 0-4-5.7',
  pricing: 'M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8z M7 7h.01',
  alerts: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9 M13.7 21a2 2 0 0 1-3.4 0',
  spend: 'M3 7h18v13H3z M3 7l3-4h12l3 4 M16 14h2',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z',
  workspaces: 'M12 2l10 5-10 5L2 7z M2 17l10 5 10-5 M2 12l10 5 10-5',
  book: 'M12 5c-3-2-6-2-10-1v15c4-1 7-1 10 1 3-2 6-2 10-1V4c-4-1-7-1-10 1z M12 5v15',
  'sign-out': 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4 M16 17l5-5-5-5 M21 12H9',
  sun: 'M12 3v2 M12 19v2 M3 12h2 M19 12h2 M5.6 5.6L7 7 M17 17l1.4 1.4 M5.6 18.4L7 17 M17 7l1.4-1.4 M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  moon: 'M21 12.8A9 9 0 0 1 11.2 3 9 9 0 1 0 21 12.8z',
  monitor: 'M3 4h18v13H3z M12 17v4 M8 21h8',
  sidebar: 'M3 4h18v16H3z M9 4v16',
  external: 'M14 3h7v7 M21 3l-10 10 M10 3H3v18h18v-7',
  close: 'M6 6l12 12 M18 6L6 18',
  plus: 'M12 5v14 M5 12h14',
  check: 'M5 12l4 4L19 6',
  copy: 'M8 8h13v13H8z M16 5V3H3v13h2',
  terminal: 'M3 4h18v16H3z M6 8l3 3-3 3 M12 15h5',
  'chevron-up': 'M6 15l6-6 6 6',
  'chevron-down': 'M6 9l6 6 6-6',
  'chevrons-up-down': 'M7 9l5-5 5 5 M7 15l5 5 5-5',
  'all-workspaces': 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z',
  // Two columns of three dots: a handle that drags its row.
  grip: 'M10 5a1 1 0 1 1-2 0 1 1 0 0 1 2 0 M16 5a1 1 0 1 1-2 0 1 1 0 0 1 2 0 M10 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0 M16 12a1 1 0 1 1-2 0 1 1 0 0 1 2 0 M10 19a1 1 0 1 1-2 0 1 1 0 0 1 2 0 M16 19a1 1 0 1 1-2 0 1 1 0 0 1 2 0',
  // The sign-in error's triangle: something to fix.
  warning: 'm10.3 3.8-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3.2l-8-14a2 2 0 0 0-3.4 0Z M12 9v4 M12 17h.01',
  search: 'M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  eye: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  'eye-off': 'M3 3l18 18 M10.6 5.1A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.2 M6.6 6.6A17.4 17.4 0 0 0 2 12s3.5 7 10 7a9.9 9.9 0 0 0 5.4-1.6 M9.9 9.9a3 3 0 0 0 4.2 4.2',
};

export function Icon({ name, className }: { name: FrameIconName; className?: string }) {
  return (
    <svg
      className={className}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

/** A count on a nav entry: its digits, and what a screen reader hears for them. */
export interface NavBadge {
  readonly text: string;
  readonly label: string;
}

/**
 * A nav entry's icon and its count. The count sits inside the icon, which
 * the collapsed sidebar and a narrow screen keep when they hide the entry's
 * label. A screen reader hears it in the link's name (`navLinkTitle`), so the
 * digits themselves are hidden from it.
 */
export function NavLinkIcon({ name, badge }: { name: IconName; badge?: NavBadge | undefined }) {
  return (
    <span className="sb-link-icon">
      <Icon name={name} />
      {badge !== undefined && (
        <span className="sb-badge" aria-hidden="true">
          {badge.text}
        </span>
      )}
    </span>
  );
}

/** A nav link's accessible name and tooltip, the count's words included: a collapsed sidebar shows nothing else of its label. */
export function navLinkTitle(label: string, badge: NavBadge | undefined): string {
  return badge === undefined ? label : `${label}: ${badge.label}`;
}
