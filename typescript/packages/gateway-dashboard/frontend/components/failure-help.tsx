// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */

// "What to do" under a failed request: what the stored error means, buttons
// to the pages that fix it, and the troubleshooting guide.

import { createContext, useContext, type ReactNode } from 'react';
import { fixLinks, type FailureGuide, type FixKey, type FixReader } from '../../src/failure-guide.js';
import { DocumentationLink } from './documentation-link.js';
import type { UserManagementValue } from './user-management/features.js';

/**
 * The reader the fix links are offered to: with user management off,
 * whoever signed in opens every page, and so does the master key, as the
 * sidebar has it. Null while the reader's permissions are still being read,
 * when no page is offered or asked about yet.
 */
export function fixReaderOf(um: Pick<UserManagementValue, 'can' | 'canInstallWide' | 'principal' | 'me'> | null): FixReader | null {
  if (um === null) return { userManagement: false, can: () => true, canInstallWide: () => true };
  if (um.principal.kind === 'master') return { userManagement: true, can: () => true, canInstallWide: () => true };
  return um.me === null ? null : { userManagement: true, can: (permission) => um.can(permission), canInstallWide: (permission) => um.canInstallWide(permission) };
}

/**
 * How a fix button navigates. The page provides its client-side link; this
 * module leaves it out so it can be rendered where Next's router is not
 * (its tests), where a plain anchor stands in.
 */
export const FixLinkContext = createContext<(props: { href: string; className: string; label: string }) => ReactNode>(({ href, className, label }) => (
  <a className={className} href={href}>
    {label}
  </a>
));

export function WhatToDo({ guide, reader, fixKey }: { guide: FailureGuide; reader: FixReader | null; fixKey: FixKey | null | 'pending' }) {
  const FixLink = useContext(FixLinkContext);
  const links = reader === null ? [] : fixLinks(guide.fixes, reader, fixKey);
  const open = links.filter((link) => link.href !== null);
  const asked = links.filter((link) => link.href === null).map((link) => link.page);
  return (
    <div className="what-to-do">
      <h4>What to do</h4>
      <p className="notice">{guide.text}</p>
      {asked.length > 0 && <p className="notice">Ask an administrator to check {listed(asked)}.</p>}
      <div className="row">
        {open.map((link) => (
          <FixLink key={link.page} className="btn btn-secondary" href={link.href!} label={`Open ${link.page}`} />
        ))}
        <DocumentationLink slug="errors-and-limits">Errors guide</DocumentationLink>
      </div>
    </div>
  );
}

function listed(pages: readonly string[]): string {
  return pages.length < 2 ? (pages[0] ?? '') : `${pages.slice(0, -1).join(', ')} and ${pages.at(-1)}`;
}
