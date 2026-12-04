// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from './markdown.js';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);
function elements(node: Node): Element[] {
  const own = 'tagName' in node ? [node as Element] : [];
  return [...own, ...('childNodes' in node ? node.childNodes.flatMap(elements) : [])];
}
const tags = (markup: string) => elements(parseFragment(markup) as unknown as Node).map((element) => element.tagName);
const attrs = (element: Element) => Object.fromEntries(element.attrs.map(({ name, value }) => [name, value]));

describe('playground Markdown', () => {
  it('renders headings, emphasis, lists, code, links, tables and blockquotes', () => {
    const reply = [
      '## Plan', '',
      'Some **bold**, *italic* and `inline code`.', '',
      '- one', '- two', '',
      '1. first', '2. second', '',
      '```ts', 'const answer = 42;', '```', '',
      'See [the docs](https://example.com/docs) or [write](mailto:team@example.com).', '',
      '| Model | Tokens |', '| --- | ---: |', '| a | 1 |', '',
      '> quoted',
    ].join('\n');
    const markup = html(reply);
    for (const tag of ['h2', 'strong', 'em', 'code', 'ul', 'ol', 'li', 'pre', 'a', 'table', 'th', 'td', 'blockquote']) {
      assert.ok(tags(markup).includes(tag), `${tag} in ${markup}`);
    }
    assert.match(markup, /<pre class="md-code"><code>const answer = 42;<\/code><\/pre>/u);
    const links = elements(parseFragment(markup) as unknown as Node).filter((element) => element.tagName === 'a').map(attrs);
    assert.deepEqual(links, [
      { href: 'https://example.com/docs', target: '_blank', rel: 'noopener noreferrer' },
      { href: 'mailto:team@example.com', target: '_blank', rel: 'noopener noreferrer' },
    ]);
  });

  it('keeps raw HTML, script, event handlers, javascript: links and images inert', () => {
    const reply = [
      '<script>alert(1)</script>', '',
      'Inline <img src=x onerror="alert(2)"> and <b onclick="alert(3)">bold</b>.', '',
      '[click](javascript:alert(4)) [data](data:text/html,<script>alert(5)</script>) [rel](/relative)', '',
      // Without slashes these resolve on the console's own origin.
      '[path](http:/keys/) [secure path](https:/keys/) [entity](&#106;avascript:alert(6)) [upper](JAVASCRIPT:alert(7))', '',
      '[reference][evil]', '', '[evil]: javascript:alert(8)', '',
      '`<b onclick="alert(9)">code</b>`', '',
      '| cell |', '| --- |', '| <img src=x onerror="alert(10)"> |', '',
      '![tracker](https://example.com/pixel.png)',
    ].join('\n');
    const markup = html(reply);
    const found = elements(parseFragment(markup) as unknown as Node);
    assert.deepEqual([...new Set(found.map((element) => element.tagName))].sort(), ['code', 'div', 'p', 'span', 'table', 'tbody', 'td', 'th', 'thead', 'tr'], markup);
    assert.ok(found.every((element) => element.attrs.every(({ name }) => name === 'class')), 'no attribute but class');
    assert.ok(markup.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'the script shows as its text');
    assert.ok(markup.includes('[image: tracker]'));
  });

  it('links autolinks and reference-style links only to http, https and mailto addresses', () => {
    const markup = html('<https://example.com/a> and https://example.com/b and [ref][docs]\n\n[docs]: https://example.com/c\n\nwrite to team@example.com');
    const hrefs = elements(parseFragment(markup) as unknown as Node).filter((element) => element.tagName === 'a').map((element) => attrs(element).href);
    assert.deepEqual(hrefs, ['https://example.com/a', 'https://example.com/b', 'https://example.com/c', 'mailto:team@example.com']);
  });

  it('renders a reply mid-stream, with its code fence still open', () => {
    const markup = html('Here is the fix:\n\n```python\nprint("partial');
    assert.match(markup, /<p>Here is the fix:<\/p><pre class="md-code"><code>print\(&quot;partial<\/code><\/pre>/u);
  });
});
