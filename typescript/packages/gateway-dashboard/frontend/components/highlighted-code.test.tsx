// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import { renderToStaticMarkup } from 'react-dom/server';
import { HighlightedCode } from './highlighted-code.js';

function textContent(node: DefaultTreeAdapterTypes.Node): string {
  if ('value' in node) return node.value;
  return 'childNodes' in node ? node.childNodes.map(textContent).join('') : '';
}

function render(text: string, language: string) {
  const html = renderToStaticMarkup(<pre><HighlightedCode text={text} language={language} /></pre>);
  assert.equal(textContent(parseFragment(html)), text, 'display and selection retain the original snippet');
  assert.doesNotMatch(html, /\sstyle=|<style[\s>]|<script[\s>]/, 'highlighting stays within the strict dashboard CSP');
  return html;
}

describe('highlighted code', () => {
  it('highlights multiline curl and environment commands without changing whitespace or shell escapes', () => {
    const command = '\n# Copy this command\nexport TOKEDEX_API_KEY=\'placeholder-only\'\ncurl https://gateway.example.test/v1/chat/completions \\\n\t-H "Authorization: Bearer $TOKEDEX_API_KEY" \\\n\t-d \'{"model":"example-model","messages":[{"role":"user","content":"it\'\\\'\'s ready"}]}\'\n';
    for (const language of ['shell', 'bash', 'sh', 'BASH']) {
      const html = render(command, language);
      assert.match(html, /class="token comment"/);
      assert.match(html, /class="token (?:builtin|function)/);
      assert.match(html, /class="token (?:environment |assign-left )?variable"/);
      assert.match(html, /class="token string"/);
    }
  });


  it('highlights npx at the start of a shell command only', () => {
    const html = render("npx @tokedex/cli gateway run\necho 'npx example'\necho run npx here", 'bash');
    assert.equal(html.match(/class="token package-runner function">npx<\/span>/g)?.length, 1);
    assert.doesNotMatch(render('npx example', 'text'), /class="token /);
  });

  it('keeps unsupported and plain-text snippets readable without guessing a language', () => {
    const text = 'OpenAI API key: your key (tokedex_ik_…)\nOverride URL: https://gateway.example.test/v1\n';
    for (const language of ['text', 'unrecognized-language', '']) {
      assert.doesNotMatch(render(text, language), /class="token /);
    }
    assert.equal(render('', 'shell'), '<pre><code class="syntax-code"></code></pre>');
  });


  it('renders only the current masked or revealed text', () => {
    const revealed = 'export TOKEDEX_API_KEY="placeholder-revealed-key"';
    assert.match(render(revealed, 'shell'), /placeholder-revealed-key/);
    const masked = render('export TOKEDEX_API_KEY="••••••••"', 'shell');
    assert.doesNotMatch(masked, /placeholder-revealed-key/);
    assert.match(masked, /••••••••/);
  });
});
