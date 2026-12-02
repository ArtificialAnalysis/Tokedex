/** @jsxRuntime automatic @jsxImportSource react */
import type { ReactNode } from 'react';
import { docHref } from '../../src/documentation.js';
import { Icon } from './nav-icon.js';

export function DocumentationLink({ slug, anchor, children = 'Documentation' }: {
  slug: Parameters<typeof docHref>[0];
  anchor?: string;
  children?: ReactNode;
}) {
  return <a className="docs-context-link" href={docHref(slug, anchor)} target="_blank" rel="noopener noreferrer" title="Opens documentation in a new tab">{children}<Icon name="external" className="action-icon" /><span className="docs-sr-only"> (opens in a new tab)</span></a>;
}
