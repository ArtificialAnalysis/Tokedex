// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { BudgetField } from './budget-field.js';

describe('a budget field', () => {
  const field = (windows?: boolean | readonly string[], amount = '') =>
    renderToStaticMarkup(<BudgetField label="Add a budget" amount={amount} window="week" onAmount={() => undefined} onWindow={() => undefined} {...(windows === undefined ? {} : { windows })} />);
  const options = (html: string) => [...html.matchAll(/<option value="([a-z]+)"/g)].map((match) => match[1]);


  it('identifies USD in the amount label before the user enters a value', () => {
    for (const amount of ['', '0.01']) {
      const html = field(true, amount);
      const label = /<label class="field-label" for="([^"]+)">Add a budget \(USD\)<\/label>/.exec(html);
      assert.ok(label, 'the visible and accessible amount label names the currency');
      assert.ok(html.includes(`<input id="${label[1]}"`), 'the currency label belongs to the amount input');
      assert.match(html, /<span class="budget-currency" aria-hidden="true">\$<\/span>/, 'the dollar symbol stays visible for empty and filled amounts');
      assert.ok(html.includes(`value="${amount}"`), 'the dollar symbol is not part of the editable numeric value');
      assert.equal(html.includes('form-error'), false);
    }
  });

  it('offers only the windows it is given, in their usual order', () => {
    assert.deepEqual(options(field(['total', 'week'])), ['week', 'total']);
  });


  it('says when what was typed is not an amount', () => {
    assert.match(field(true, '12.345'), /A dollar amount such as 50 or 12\.50\./);
    assert.equal(field(true, '12.50').includes('form-error'), false);
  });
});
