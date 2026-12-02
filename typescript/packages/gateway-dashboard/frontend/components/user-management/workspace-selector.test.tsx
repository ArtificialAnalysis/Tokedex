// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ScopeOption } from '../../../src/user-management/workspaces.js';
import { WorkspaceSelector } from './workspace-selector.js';

const DEFAULT: ScopeOption = { id: 'ws_default', name: 'Default', swatch: 0, initial: 'D' };
const PLATFORM: ScopeOption = { id: 'ws_platform', name: 'Platform team', swatch: 2, initial: 'P', note: 'Paused' };

describe('the workspace selector', () => {
  const html = renderToStaticMarkup(<WorkspaceSelector current={PLATFORM} options={[DEFAULT, PLATFORM]} onSelect={() => undefined} />);


  it("carries no inline style, which the dashboard's CSP refuses", () => {
    assert.doesNotMatch(html, /\sstyle=/);
    const all = renderToStaticMarkup(<WorkspaceSelector current={{ id: 'all', name: 'All workspaces', swatch: 'all', initial: '∗' }} options={[]} onSelect={() => undefined} />);
    assert.match(all, /scope-av ws-swatch-all/);
    assert.match(all, /class="scope-av ws-swatch-all" aria-hidden="true"><svg/);
    assert.doesNotMatch(all, /∗/);
    assert.doesNotMatch(all, /\sstyle=/);
  });
});
