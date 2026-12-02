import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'vitest';
import { CLIENT_DIALECTS, CODING_AGENT_DEFAULT_MODELS, QUICK_START_MODEL, ROUTER_PREFIX, catalogueCandidates, preferredCodingAgentModel, preferredConcreteModel, preferredModel, type CatalogueModelRow } from './model-choice.js';

describe('coding agent defaults', () => {
  it('prefers the user-selected model only when callable and keeps a valid fallback', () => {
    for (const agent of ['codex', 'claude-code'] as const) {
      const preferred = { id: CODING_AGENT_DEFAULT_MODELS[agent], kind: 'group' as const };
      const fallback = { id: 'fixture-alternative', kind: 'group' as const };
      assert.equal(preferredCodingAgentModel(agent, [fallback, preferred]), preferred.id);
      assert.equal(preferredCodingAgentModel(agent, [fallback]), fallback.id);
      assert.equal(preferredCodingAgentModel(agent, []), null);
    }
  });

  it('chooses each default from the ids the compiled catalogue makes callable, ahead of a competing model', () => {
    const { compiled } = JSON.parse(readFileSync(new URL('../../../catalogue/production/expected/compiled.v1.json', import.meta.url), 'utf8')) as {
      compiled: { deploymentGroups: Array<{ publicModelId: string; clientDialectId: string; enabled: boolean; addressable?: false; discovery: { listed: boolean } }> };
    };
    for (const [agent, dialect] of [['codex', CLIENT_DIALECTS.responses], ['claude-code', CLIENT_DIALECTS.messages]] as const) {
      const callable = compiled.deploymentGroups
        .filter((group) => group.clientDialectId === dialect && group.enabled && group.discovery.listed && group.addressable !== false)
        .map((group) => ({ id: group.publicModelId, kind: 'group' as const }));
      const preferred = CODING_AGENT_DEFAULT_MODELS[agent];
      // First in line, so a default that never matches falls back to it instead of passing.
      const competitor = callable.find(({ id }) => id !== preferred && !id.startsWith(ROUTER_PREFIX));
      assert.ok(competitor, dialect);
      assert.equal(preferredCodingAgentModel(agent, [competitor, ...callable.filter((candidate) => candidate !== competitor)]), preferred, agent);
    }
  });
});

// Invented ids only: the order and the kinds are what the choice reads.
const alias = (name: string) => `${ROUTER_PREFIX}${name}`;

describe('preferredModel', () => {
  it('prefers a router for one provider, then one across providers, then any reviewed model, then a custom one', () => {
    const plain = { id: 'fixture-plain', kind: 'group' as const };
    const custom = { id: 'fixture-custom', kind: 'custom' as const };
    const across = { id: alias('fixture-mix'), kind: 'model-group' as const };
    const single = { id: alias('fixture-zeta'), kind: 'group' as const };
    assert.equal(preferredModel([custom, plain, across, single]), single.id);
    assert.equal(preferredModel([custom, plain, across]), across.id);
    assert.equal(preferredModel([custom, plain]), plain.id);
    assert.equal(preferredModel([custom]), custom.id);
    assert.equal(preferredModel([]), null, 'nothing callable names nothing');
  });



  it('works from `/v1/models` alone, which says only which models are custom', () => {
    assert.equal(preferredModel([{ id: 'fixture-plain' }, { id: alias('fixture-zeta') }]), alias('fixture-zeta'));
    assert.equal(preferredModel([{ id: alias('fixture-custom-looking'), kind: 'custom' }, { id: 'fixture-plain' }]), 'fixture-plain');
  });
});

describe('preferredConcreteModel', () => {

  it('prefers the quick-start example only when it is callable as a reviewed model', () => {
    // Discovery lists maker-prefixed public ids, so a bare id would never be chosen.
    assert.match(QUICK_START_MODEL, /^[a-z0-9-]+\/[^/\s]+$/u);
    assert.ok(!QUICK_START_MODEL.startsWith(ROUTER_PREFIX));
    const other = { id: 'fixture-other', kind: 'group' as const };
    const example = { id: QUICK_START_MODEL, kind: 'group' as const };
    assert.equal(preferredConcreteModel([other, example]), example.id);
    assert.equal(preferredConcreteModel([other, { ...example, kind: 'custom' }]), other.id);
    assert.equal(preferredConcreteModel([other]), other.id);
  });
});

describe('catalogue candidates', () => {
  const rows: readonly CatalogueModelRow[] = [
    { id: 'fixture-chat-only', clientDialects: [CLIENT_DIALECTS.chat], kind: 'group' },
    { id: alias('fixture-messages'), clientDialects: [CLIENT_DIALECTS.messages, CLIENT_DIALECTS.chat], kind: 'group' },
    { id: 'fixture-responses', clientDialects: [CLIENT_DIALECTS.responses] },
  ];

  it('keeps only the models callable on the API, and inside an allowed list', () => {
    assert.deepEqual(catalogueCandidates(rows, 'chat').map(({ id }) => id), ['fixture-chat-only', alias('fixture-messages')]);
    assert.deepEqual(catalogueCandidates(rows, 'chat', ['fixture-chat-only']).map(({ id }) => id), ['fixture-chat-only']);
    assert.deepEqual(catalogueCandidates(rows, 'responses').map(({ id }) => id), ['fixture-responses']);
  });

});
