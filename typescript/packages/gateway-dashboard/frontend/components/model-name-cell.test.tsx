// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as client from '../../src/client.js';
import { ModelNameCell } from './model-name-cell.js';
import { buildModelsInventory } from './models-inventory.js';

const NOW = Date.UTC(2031, 0, 20, 12);

function group(id: string, addedAt?: string): client.CompiledGroupView {
  return {
    groupId: id, publicModelId: `${id}-model`, clientDialectId: 'openai.chat-completions', enabled: true, listed: true,
    addressable: true, available: true, gatewayStatus: 'routeable', ...(addedAt === undefined ? {} : { addedAt }),
  };
}

function render(groups: readonly client.CompiledGroupView[], now: number = NOW): string {
  const { models } = buildModelsInventory({ groups, modelGroupInventory: [], view: null, customModels: [] });
  return renderToStaticMarkup(<table><tbody>{models.map((row) => <tr key={row.publicModelId}>
    <ModelNameCell row={row} now={now} onSelect={() => undefined} />
  </tr>)}</tbody></table>);
}

test('marks a recently added model beside its name, never inside it', () => {
  const html = render([group('fixture-new', '2031-01-17'), group('fixture-old', '2030-12-01'), group('fixture-undated')]);
  assert.equal(html.match(/class="chip chip-accent models-new"/gu)?.length, 1, 'only the recent model is marked');
  // The name button's text stays the bare model id, with the chip after it.
  assert.match(html, /<button class="models-name">fixture-new-model<\/button><span class="chip chip-accent models-new">New · added 3 days ago<\/span><div/u);
  assert.match(html, /<button class="models-name">fixture-old-model<\/button><div/u);
  assert.match(html, /<button class="models-name">fixture-undated-model<\/button><div/u);
  // Class-only markup: the page's content security policy refuses inline styles.
  assert.doesNotMatch(html, /style=/u);
});
