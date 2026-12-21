/** @jsxRuntime automatic @jsxImportSource react */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompiledModelGroupInventory, ModelGroupPreview } from '../../src/client.js';
import { RouterPickPreview } from './router-pick-preview.js';
import { RankingTable } from './router-ranking.js';
import { parseModelGroupPreview } from '../../src/client.js';
import { routerChoice } from './optima-review.js';

const member = (id: string, allowed = true): ModelGroupPreview['members'][number] => ({ modelId: id, displayName: `Maker ${id}`, providerAllowed: allowed,
  publicModelIds: { 'fixture.chat': `public/${id}` }, permittedProviders: allowed ? ['fixture-provider'] : [], sourceGroupIds: { 'fixture.chat': id }, rankingVariantId: 'fixture-default',
  rankingVariants: [{ variantId: 'fixture-default', effort: 'high', reasoning: true, intelligenceIndex: { value: 50, estimated: false }, costPerTask: { usd: '0.02' }, timePerTask: null }],
});
const inspection = (pick?: string) => ({ clientDialectId: 'fixture.chat', candidates: [
  { modelId: 'one', groupId: 'effective-member-only', available: true },
], ...(pick === undefined ? {} : { pick }) });
const result: ModelGroupPreview = { selection: 'intelligence', members: [member('one')],
  explanation: { members: [{ model: 'one', outcome: 'ranked', position: 1, metrics: { intelligence: 50 } }] }, readiness: [inspection('one')] };
const inventory: CompiledModelGroupInventory[] = [{
  modelGroupId: 'fixture-reviewed', publicModelId: 'fixture-router', enabled: true, listed: true,
  strategy: { id: 'fixture-strategy', version: '1' }, maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [],
  clientDialects: [{ clientDialectId: 'fixture.chat', available: true,
    candidates: inspection().candidates, readiness: inspection('one'),
    strategyExplanation: { members: [{ model: 'one', outcome: 'ranked', position: 1, metrics: { intelligence: 80 } }] },
  }],
}];
const render = (preview: ModelGroupPreview = result) => renderToStaticMarkup(<RouterPickPreview result={preview} />);
const answer = (html: string) => html.slice(0, html.indexOf('<details'));

test('minimal card names the pick and strategy, with only a count toggle and one bottom sentence', () => {
  const html = render();
  assert.match(answer(html), /<h4[^>]*>Maker one<\/h4>/);
  assert.match(answer(html), /Smartest ready model/);
  assert.doesNotMatch(answer(html), /Intelligence Index|50|Right now|Other ready|Draft|fixture|<code>/);
  assert.match(html, /<details[^>]*><summary>1 model<\/summary>/);
  assert.match(html, /aria-label="Router members"/);
  assert.match(html, /Copy model id/);
  assert.match(html, /Can change per request\./);
  assert.doesNotMatch(html, /<table|<th|Model details|reasoning|variant|<code|\sstyle=|<details[^>]*\bopen\b/);
  assert.equal(html.match(/class="rt-preview-metric"/g)?.length, 1);
  assert.match(html, /aria-label="Intelligence Index: 50 index"/);
});

test('the public copy control is unavailable for member-only and internal identities', () => {
  const identities: readonly ModelGroupPreview['members'][number]['publicModelIds'][] = [{}, { 'fixture.chat': 'aa-release:invented-internal' }];
  for (const publicModelIds of identities) {
    const html = render({ ...result, members: [{ ...member('one'), publicModelIds }] });
    assert.match(html, /Copy unavailable: no public address/);
    assert.match(html, /disabled="" aria-label="Copy model id"/);
    assert.doesNotMatch(html, /aa-release:|public\/|effective-member-only/);
  }
});

test('members follow engine rank order, with provider exclusions retained after ranked members', () => {
  const html = render({ ...result, members: [member('denied', false), member('one'), member('two')],
    explanation: { members: [{ model: 'two', outcome: 'ranked', position: 1, metrics: { intelligence: 70 } },
      { model: 'one', outcome: 'ranked', position: 2, metrics: { intelligence: 50 } }] },
  });
  const list = html.slice(html.indexOf('<ul'));
  assert.ok(list.indexOf('Maker two') < list.indexOf('Maker one'));
  assert.ok(list.indexOf('Maker one') < list.indexOf('Maker denied'));
  assert.match(list, /Provider excluded/);
  assert.doesNotMatch(list, /<td|Not ranked|>1<|>2</);
  assert.match(answer(html), /Maker one/);
  assert.doesNotMatch(answer(html), /Maker denied/);
});


test('disabled and none-ready cases do not invent a winner or repeat status', () => {
  const disabled = answer(renderToStaticMarkup(<RouterPickPreview result={result} enabled={false} />));
  assert.match(disabled, /Router disabled/);
  assert.doesNotMatch(disabled, /Maker one|Also ready|ready model/);
  const none = answer(render({ ...result, readiness: [{ ...inspection(), candidates: [] }] }));
  assert.match(none, /No model is ready/);
  assert.doesNotMatch(none, /Maker one/);
  assert.doesNotMatch(disabled + none, /Compare in Optima/);
});

test('Optima uses the release and the selected variant effort, never the serving address or variant ID', () => {
  const parsed = parseModelGroupPreview({ ...result, members: [{ ...member('one'), releaseSlug: 'fixture-release' }] });
  const selected = parsed.members[0]!;
  assert.deepEqual(routerChoice(selected), { name: 'Maker one', releaseSlug: 'fixture-release', effort: 'high' });
  assert.deepEqual(routerChoice({ ...selected, rankingVariantId: 'missing' }), { name: 'Maker one', releaseSlug: 'fixture-release' });
});

test('the draft preview explains why the gateway refused a callable address', () => {
  const html = render({ ...result, readiness: [{ ...inspection(), candidates: [] }],
    addressProblem: 'The models do not share one projection contract' });
  assert.match(answer(html), /Router can’t connect/);
  assert.match(answer(html), /The models do not share one projection contract/);
  assert.doesNotMatch(html, /No model is ready|Can change per request/);
});




test('saved one-attempt routers show the next two ready chips without promising retries', () => {
  const members = ['one', 'two', 'three', 'four', 'denied'].map((id) => member(id, id !== 'denied'));
  const explanation: ModelGroupPreview['explanation'] = { members: ['one', 'three', 'two', 'four'].map((model, index) => ({ model, outcome: 'ranked', position: index + 1, metrics: {} })) };
  const readiness = { ...inspection('one'), candidates: members.map((entry) => ({ modelId: entry.modelId, groupId: entry.modelId, available: entry.providerAllowed })) };
  const saved: CompiledModelGroupInventory[] = [{ ...inventory[0]!, maxRequestNativeAttempts: 1, fallbackEligibleFailureClasses: [],
    clientDialects: [{ clientDialectId: 'fixture.chat', available: true, candidates: readiness.candidates, readiness, strategyExplanation: explanation }],
  }];
  const html = answer(renderToStaticMarkup(<RouterPickPreview result={{ ...result, members, explanation, readiness: [readiness] }} inventory={saved} saved />));
  assert.match(html, /Also ready/);
  assert.match(html, /Compare in Optima \(3\)/);
  assert.ok(html.indexOf('Maker three') < html.indexOf('Maker two'));
  assert.doesNotMatch(html, /Maker four|Maker denied|Fallbacks|retry|retries|→/i);
});

test('missing ranking facts keep distinct short reasons without claiming absent benchmarks', () => {
  for (const [detail, words] of [['estimated-index', 'Estimated index'], ['no-ranking-variant', 'Choose variant'],
    ['no-published-task-metric', 'No task metric'], ['missing-price', 'Price unavailable'], ['disagreeing-prices', 'Prices disagree'], ['unknown-gap', 'Ranking unavailable']]) {
    const { rankingVariantId: _pin, ...unpinned } = member('one');
    const measured = detail === 'no-ranking-variant' ? unpinned : { ...member('one'), rankingVariants: member('one').rankingVariants.map((variant) => ({ ...variant,
      intelligenceIndex: { value: 50, estimated: detail === 'estimated-index' },
    })) };
    const html = render({ ...result, members: [measured], readiness: [inspection()], explanation: { members: [{ model: 'one', outcome: 'excluded', reason: 'missing-fact', fact: 'intelligence', detail: detail! }] } });
    assert.ok(html.includes(`data-tooltip="${words}"`));
    assert.doesNotMatch(html, /No benchmark data|estimated-index|no-ranking-variant|missing-fact|unknown-gap/);
    assert.doesNotMatch(answer(html), /Maker one/);
    assert.doesNotMatch(html, /rt-preview-metric/);
  }
});

test('only the authoritative strategy metric is shown; ambiguous strategies show no number', () => {
  const preview = { ...result, explanation: { members: [{ ...result.explanation.members[0]!, metrics: { intelligence: 51.3, price: 5, 'cost-per-task': 0.0125, 'time-per-task': 12.3 } }] } };
  const units = ['$5/M', '$0.0125 / task', '12.3 s / task', '51.3 index'];
  for (const [selection, label, metric] of [['price', 'Cheapest ready model', '$5/M'], ['cost-per-task', 'Cheapest ready model', '$0.0125 / task'],
    ['time-per-task', 'Fastest ready model', '12.3 s / task'], ['intelligence', 'Smartest ready model', '51.3 index']] as const) {
    const html = render({ ...preview, selection });
    assert.match(answer(html), new RegExp(label));
    assert.ok(html.includes(`>${metric}</span>`));
    for (const other of units.filter((unit) => unit !== metric)) assert.ok(!html.includes(`>${other}</span>`));
    assert.equal(html.match(/class="rt-preview-metric"/g)?.length, 1);
  }
  const custom = render({ ...preview, selection: 'custom' });
  assert.match(custom, /Selected by strategy/);
  assert.doesNotMatch(custom, /rt-preview-metric|Smartest|Cheapest|Fastest/);
});

test('the benchmark table ranks by the saved positions and names the shared effort only once', () => {
  const tree = { strategy: { pipeline: [{ filter: { intelligence: { '>=': 45 } } }, { sort: [{ 'cost-per-task': 'asc' }] }] } };
  const members = [
    { model: 'two', outcome: 'ranked', position: 2, metrics: { 'cost-per-task': 0.02 } },
    { model: 'one', outcome: 'ranked', position: 1, metrics: { 'cost-per-task': 0.02 } },
  ] as const;
  const html = renderToStaticMarkup(<RankingTable label="Saved ranking" tree={tree} members={members}
    preview={{ ...result, members: [member('two'), member('one')] }} />);
  assert.match(html, /Lowest cost per task/);
  assert.match(html, /Intelligence Index of at least 45/);
  assert.equal(html.match(/High effort/g)?.length, 1);
  assert.match(html, /Maker one.*rt-number">50<.*rt-number">\$0.02<.*Ranked 1.*Maker two.*Ranked 2/);
  const fallback = renderToStaticMarkup(<RankingTable label="Saved ranking" tree={tree} members={members} preview={null} />);
  assert.match(fallback, /Why.*\$0.02 per task/);
  assert.doesNotMatch(fallback, /High effort/);
});

test('a time ranking identifies exclusions without borrowing a missing benchmark or simplifying extra rules', () => {
  const filter = { filter: { intelligence: { '>': 35 } } };
  const sort = { sort: [{ 'time-per-task': 'asc' }] };
  const model = member('one');
  const preview = { ...result, members: [{ ...model, rankingVariants: model.rankingVariants.map((v) => ({
    ...v, intelligenceIndex: { estimated: true, value: 80 }, timePerTask: { seconds: 17.3 },
  })) }] };
  const members = [{ model: 'one', outcome: 'excluded', reason: 'missing-fact', detail: 'estimated-index' }] as const;
  const html = renderToStaticMarkup(<RankingTable label="Saved ranking" tree={{ strategy: { pipeline: [filter, sort] } }} members={members} preview={preview} />);
  assert.match(html, /Intelligence Index above 35/);
  assert.match(html, /Maker one.*rt-number">—<.*17.3 s.*Excluded.*Only an estimated Intelligence Index/);
  const complex = { strategy: { pipeline: [filter, { filter: { price: { '<': 4 } } }, sort] } };
  const full = renderToStaticMarkup(<RankingTable label="Saved ranking" tree={complex} members={members} preview={preview} />);
  assert.match(full, /Shortest estimated time.*Intelligence Index above 35 and a price below \$4.00 per 1M tokens/);
  assert.match(full, /Index.*Price \/ 1M tokens.*Est. time.*Maker one.*Only an estimated Intelligence Index/);
  assert.doesNotMatch(full, /<th>Why/);
});

test('saved rankings use the served API order and metrics even when the preview picks a different model', () => {
  const strategyTree = { strategy: { pipeline: [{ filter: { 'cost-per-task': { '<=': 1 } } }, { sort: [{ intelligence: 'desc' }] }] } };
  const preview = parseModelGroupPreview({ ...result, strategyTree, members: [member('one'), member('two')] });
  const html = renderToStaticMarkup(<RouterPickPreview result={preview} inventory={inventory} saved />);
  assert.match(html, /Highest Intelligence Index.*Require a cost of at most \$1 per task/);
  assert.match(html, /Cost \/ task.*Index.*Maker one.*rt-number">\$0.02<.*rt-number">80<.*Ranked 1/);
  assert.doesNotMatch(html.slice(html.indexOf('<table')), /Maker two|>50<|Est. time/);
  const unserved = [{ ...inventory[0]!, clientDialects: [] }];
  assert.doesNotMatch(renderToStaticMarkup(<RouterPickPreview result={preview} inventory={unserved} saved />), /<table/);
});

test('ordered and single-metric rankings show only the fields read by the strategy', () => {
  for (const [pipeline, title, column] of [
    [[], 'Listed order', ''],
    [[{ sort: [{ intelligence: 'desc' }] }], 'Highest Intelligence Index', 'Index'],
    [[{ sort: [{ 'cost-per-task': 'asc' }] }], 'Lowest cost per task', 'Cost / task'],
    [[{ sort: [{ 'time-per-task': 'asc' }] }], 'Shortest estimated time per task', 'Est. time / task'],
    [[{ sort: [{ price: 'asc' }] }], 'Lowest price', 'Price / 1M tokens'],
  ] as const) {
    const html = render({ ...result, strategyTree: { strategy: { pipeline } } });
    assert.ok(html.includes(`<h4>${title}</h4>`));
    assert.deepEqual([...html.matchAll(/<th class="rt-number">([^<]+)</g)].map((match) => match[1]), column ? [column] : []);
    if (!column || column.startsWith('Price')) assert.doesNotMatch(html, /High effort/);
  }
});

test('combined filters and sort keys retain the price blend, provider limit and all tie-breaks', () => {
  const strategyTree = { strategy: { pipeline: [
    { filter: { and: [{ price: { '<': 4 } }, { provider: { in: ['fixture-provider'] } }, { intelligence: { '>': 30 } }] } },
    { sort: [{ intelligence: 'asc' }, { 'time-per-task': 'desc' }, { 'cost-per-task': 'asc' }] },
  ] }, facts: { price: { priceBlend: { inputWeight: 3, outputWeight: 1 } } } };
  const html = render(parseModelGroupPreview({ ...result, strategyTree, members: [{ ...member('one'), rankingPrice: 1.25 }],
    explanation: { members: [{ model: 'one', outcome: 'ranked', position: 1, metrics: { intelligence: 44, 'time-per-task': 12, 'cost-per-task': 0.004 } }] } }));
  assert.match(html, /Lowest Intelligence Index.*fixture-provider.*Intelligence Index above 30/);
  assert.match(html, /Break ties by estimated time per task, highest first, then by cost per task, lowest first.*3:1/);
  assert.match(html, /Price \/ 1M tokens.*Index.*Est. time.*Cost \/ task.*\$1.25.*>44<.*12 s.*\$0.0040/);
  assert.equal(html.match(/>Index<\/th>/g)?.length, 1);
});

test('unknown rules retain the explanation instead of showing a partial ranking rule', () => {
  const html = render({ ...result, strategyTree: { strategy: { pipeline: [{ filter: { unknown: {} } }, { sort: [{ intelligence: 'desc' }] }] } } });
  assert.match(html, /<th>Why.*Maker one.*Intelligence Index 50/);
  assert.doesNotMatch(html, /Highest Intelligence Index/);
});
