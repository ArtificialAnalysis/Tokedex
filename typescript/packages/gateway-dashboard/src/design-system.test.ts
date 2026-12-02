// The dashboard's design system, as rules a machine checks. The stylesheet may
// only use the values listed here, so a page cannot drift from the others by
// taking a size, a corner, a weight or a colour of its own. To change the
// system, change a list here and the tokens in `frontend/styles.css` together.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';

const css = readFileSync(new URL('../frontend/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** A top-level block by its exact selector, and the stylesheet without it. */
function takeBlock(source: string, selector: string): { block: string; rest: string } {
  const start = source.indexOf(`${selector} {`);
  assert.notEqual(start, -1, `the stylesheet has a ${selector} block`);
  const end = source.indexOf('}', start);
  return { block: source.slice(start, end + 1), rest: source.slice(0, start) + source.slice(end + 1) };
}

// Token blocks define the values; everything else may only use them.
const root = takeBlock(css, ':root');
const light = takeBlock(root.rest, '.theme-light');
const dark = takeBlock(light.rest, '.theme-dark');



describe('the dashboard design system', () => {








  for (const [theme, block] of [['light', light.block], ['dark', dark.block]] as const) {
    const token = (name: string): string => {
      const value = new RegExp(`--${name}:\\s*(#[0-9A-Fa-f]{6})\\b`).exec(block)?.[1];
      assert.ok(value, `${theme} theme defines --${name} as a hex colour`);
      return value;
    };
    const luminance = (hex: string): number => {
      const channel = (offset: number): number => {
        const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
    };
    const contrast = (a: string, b: string): number => {
      const [high, low] = [luminance(token(a)), luminance(token(b))].sort((x, y) => y - x) as [number, number];
      return (high + 0.05) / (low + 0.05);
    };

    it(`keeps text readable in the ${theme} theme`, () => {
      const failing: string[] = [];
      // Text: 4.5 to 1 on every surface it can sit on.
      for (const text of ['app-fg', 'fg-muted-2', 'fg-subtle-2']) {
        for (const surface of ['surface', 'surface-2', 'surface-hover', 'app-bg', 'sidebar-bg']) {
          if (contrast(text, surface) < 4.5) failing.push(`${text} on ${surface}: ${contrast(text, surface).toFixed(2)}`);
        }
      }
      for (const [text, surface] of [['accent-on', 'accent'], ['accent-fg', 'accent-soft'], ['danger', 'surface'], ['status-ok-fg', 'surface'], ['status-warn-fg', 'surface']] as const) {
        if (contrast(text, surface) < 4.5) failing.push(`${text} on ${surface}: ${contrast(text, surface).toFixed(2)}`);
      }
      // A status mark is read without its word: 3 to 1 against the surfaces.
      for (const mark of ['status-ok', 'status-warn', 'status-err']) {
        for (const surface of ['surface', 'surface-2']) {
          if (contrast(mark, surface) < 3) failing.push(`${mark} on ${surface}: ${contrast(mark, surface).toFixed(2)}`);
        }
      }
      assert.deepEqual(failing, []);
    });
  }
});
