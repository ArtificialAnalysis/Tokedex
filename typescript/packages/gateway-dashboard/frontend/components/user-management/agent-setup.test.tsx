// The tsx test runner applies a tsconfig only to the files it includes, and neither the package
// nor the root tsconfig includes frontend/, so the JSX runtime is named here.
/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CODING_AGENT_LABELS, PRIMARY_CODING_AGENTS } from '../../../src/agent-configs.js';
import { AgentSetup, AgentSetupFor } from './agent-setup.js';

const token = 'tokedex_ik_fixture-token-0123456789';

describe('the coding agent setup', () => {
  const page = globalThis as { window?: unknown; localStorage?: unknown };
  let saved: string | null = null;
  beforeEach(() => {
    saved = null;
    page.window = { location: { origin: 'http://gateway.test' } };
    page.localStorage = { getItem: () => saved, setItem: () => undefined };
  });
  afterEach(() => {
    delete page.window;
    delete page.localStorage;
  });

  it('discloses translated search and requires a choice before copying limited Codex setups', () => {
    const dialect = 'openai.responses';
    const profile = { providerDialectIds: [dialect], reasoningEfforts: [], reasoningModes: [], fidelityModes: ['strict'] as const, toolNamespaceModes: ['strict'] as const };
    for (const codexSearch of ['native', 'translated', 'cached', 'cached-translated', 'disabled', 'incompatible', undefined] as const) {
      const row = { id: 'fixture-model', clientDialects: [dialect], clientProfiles: { [dialect]: profile }, ...(codexSearch && { codexSearch }) };
      const html = renderToStaticMarkup(<AgentSetupFor agent="codex" catalogue={{ status: 'loaded', rows: [row] }} token={null} allowedModels={null} keyPanel={null} />);
      assert.equal(html.includes('Copy setup prompt'), codexSearch === 'native' || codexSearch === 'translated');
      assert.equal(html.includes('Continue without web search'), codexSearch === 'disabled' || codexSearch === undefined);
      if (codexSearch === 'translated' || codexSearch === 'cached-translated') assert.match(html, /public web.*fees/);
      if (codexSearch === 'translated') assert.match(html, /best_effort header.*strict fidelity.*disable web search/);
      if (codexSearch === 'cached') assert.match(html, /Use cached web search/);
      if (codexSearch === 'incompatible') assert.match(html, /required Codex tools/);
      if (!codexSearch) assert.match(html, /unverified/);
    }
  });

  it('offers the primary harnesses as marked tabs and the rest under More tools, Claude Code first, with its prompt to copy', () => {
    const html = renderToStaticMarkup(<AgentSetup keyId={null} token={null} allowedModels={null} keyPanel={<p>key panel</p>} />);
    const tabs = [...html.matchAll(/role="tab"[^>]*>(.*?)<\/button>/g)].map((match) => match[1]!);
    // Each tab's name as a screen reader hears it: a mark is hidden from it.
    const labels = tabs.map((tab) => tab.replace(/<span[^>]*aria-hidden="true"[^>]*>.*?<\/span>/g, '').replace(/<[^>]+>/g, ''));
    // Claude Code's method tabs follow the harness tabs.
    assert.deepEqual(labels.slice(0, PRIMARY_CODING_AGENTS.length), PRIMARY_CODING_AGENTS.map((id) => CODING_AGENT_LABELS[id]));
    assert.deepEqual(labels.slice(PRIMARY_CODING_AGENTS.length), ['CLI', 'Desktop app']);
    for (const tab of tabs.slice(0, PRIMARY_CODING_AGENTS.length)) assert.match(tab, /class="agent-mark/, 'each harness tab has its mark');
    assert.match(html, /<option value=""[^>]*>More tools…<\/option><option value="kimi-code">Kimi Code<\/option>/);
    assert.match(html, />Model<.*?>Gateway key<.*?key panel.*?<h4[^>]*>Set up with a prompt<\/h4>/s);
    assert.match(html, /Paste the prompt into a coding agent on this computer\. It will ask whether to configure the Claude Code CLI, desktop app, or both\./);
    assert.match(html, />Copy setup prompt<\/button>/);
    const preview = html.match(/aria-expanded="false" aria-controls="([^"]+)">Preview prompt<\/button>/);
    assert.ok(preview);
    assert.ok(html.includes(`id="${preview[1]}" hidden="" aria-label="Claude Code prompt"`));
    assert.match(html, /<details class="agent-manual-setup"><summary>.*?Manual instructions<\/summary>.*?role="tablist" aria-label="Claude Code manual setup"/s);
    // The catalogue is not read yet: no model is named, and nothing claims one is missing.
    assert.match(html, /Reading the models…/);
  });

  it('keeps the key out of the default prompt, including its masked prefix', () => {
    saved = JSON.stringify('mirror');
    const html = renderToStaticMarkup(<AgentSetup keyId={null} token={token} allowedModels={null} keyPanel={null} />);
    assert.match(html, /aria-label="Mirror prompt"/);
    // The command is highlighted: read it as text.
    const prompt = html.match(/<pre[^>]*aria-label="Mirror prompt">(.*?)<\/pre>/s)![1]!;
    assert.doesNotMatch(prompt, /tokedex_ik_fixtur/);
    assert.equal(html.includes(token), false);
    assert.match(html, />Show key</);
    assert.doesNotMatch(html, />Gateway key</);
    assert.match(html, />Copy setup prompt<\/button>/);
  });

  it('keeps a harness someone picked before, and an unknown one falls back to Claude Code', () => {
    saved = JSON.stringify('mirror');
    assert.match(renderToStaticMarkup(<AgentSetup keyId={null} token={null} allowedModels={null} keyPanel={null} />), /<option value="mirror" selected="">Mirror<\/option>/);
    saved = JSON.stringify('not-a-harness');
    assert.match(renderToStaticMarkup(<AgentSetup keyId={null} token={null} allowedModels={null} keyPanel={null} />), /aria-label="Claude Code prompt"/);
  });


  it('sets one harness up with no harness picker, for a drawer that names it', () => {
    const html = renderToStaticMarkup(<AgentSetupFor agent="grok-build" catalogue={{ status: 'loading' }} token={null} allowedModels={null} keyPanel={<p>key panel</p>} />);
    assert.doesNotMatch(html, /More tools|aria-label="Coding agent"/);
    assert.match(html, /aria-label="Grok Build prompt"/);
    assert.doesNotMatch(html, /role="tablist"/);
    assert.doesNotMatch(html, /It will ask whether to configure/);
    assert.match(html, />Manual instructions<\/summary>/);
    assert.match(html, /aria-label="Grok Build config file"/);
  });

});
