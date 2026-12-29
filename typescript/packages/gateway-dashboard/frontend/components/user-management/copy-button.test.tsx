// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { TestContext } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CopyButton, copyText } from './copy-button.js';

/** A clipboard and temporary selection, with no real browser or secret. */
function clipboard(t: TestContext, options: {
  secure?: boolean;
  write?: (text: string) => Promise<void>;
  select?: () => void;
  legacyCopy?: () => boolean;
} = {}) {
  let areasCreated = 0;
  const attached = new Set<object>();
  const area = {
    value: '',
    className: '',
    setAttribute: () => undefined,
    select: options.select ?? (() => undefined),
    remove: () => attached.delete(area),
  };
  const globals = {
    navigator: { clipboard: options.write === undefined ? undefined : { writeText: options.write } },
    window: { isSecureContext: options.secure ?? true },
    document: {
      activeElement: null,
      getSelection: () => null,
      createElement: (tag: string) => {
        assert.equal(tag, 'textarea');
        areasCreated += 1;
        return area;
      },
      body: { appendChild: (child: object) => attached.add(child) },
      execCommand: (command: string) => {
        assert.equal(command, 'copy');
        return options.legacyCopy?.() ?? false;
      },
    },
  };
  for (const [name, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.onTestFinished(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return { attached, area, areasCreated: () => areasCreated };
}

describe('copying text', () => {
  it('uses the secure clipboard without placing the text in the page', async (t) => {
    const written: string[] = [];
    const page = clipboard(t, { write: async (text) => { written.push(text); } });
    assert.equal(await copyText('placeholder-only'), true);
    assert.deepEqual(written, ['placeholder-only']);
    assert.equal(page.areasCreated(), 0);
  });

  it('respects clipboard denial for a secret and retries only on another copy', async (t) => {
    let attempts = 0;
    const page = clipboard(t, {
      write: async () => { if (++attempts === 1) throw new Error('Permission denied'); },
      legacyCopy: () => true,
    });
    assert.equal(await copyText('placeholder-only', true), false);
    assert.equal(page.areasCreated(), 0);
    assert.equal(await copyText('placeholder-only', true), true);
    assert.equal(attempts, 2);
  });

  it('falls back when clipboard permission is refused and removes the temporary text', async (t) => {
    const page = clipboard(t, {
      write: async () => { throw new Error('Permission denied'); },
      legacyCopy: () => true,
    });
    assert.equal(await copyText('placeholder-only'), true);
    assert.equal(page.area.value, 'placeholder-only');
    assert.equal(page.attached.size, 0);
  });


});

describe('copy feedback', () => {
  it('reserves a live feedback slot without rendering the text being copied', () => {
    const html = renderToStaticMarkup(<CopyButton text="secret-placeholder-only" />);
    assert.match(html, /class="copy-control"/);
    assert.match(html, /class="copy-status" role="status" aria-live="polite"><\/span>/);
    assert.equal(html.includes('secret-placeholder-only'), false);
    assert.equal(html.includes('<textarea'), false);
  });

  it('keeps an optional recovery action hidden until copying fails', () => {
    const html = renderToStaticMarkup(<CopyButton text="placeholder-only" failureAction={<button>Show command</button>} />);
    assert.equal(html.includes('Show command'), false);
  });
});
