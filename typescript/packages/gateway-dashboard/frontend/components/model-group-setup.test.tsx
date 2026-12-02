import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { CompiledAddressesView, CompiledGroupView, CompiledModelGroupBody, CustomModelRow, CompiledModelGroupStrategy, RankingVariant } from '../../src/client.js';
import {
  autoAttempts, defaultFailureClasses, failureClassText, fallbackSummary,
  initialRankingVariant, parseAttempts, pickableCustomStrategies, rankingVariantLabel,
  reservedInternalIds, routerChoices, routerFormats, routerIdProblem, routerInternalId,
  routerMember, routerSaveProblem, routerWarnings, routerStrategyCards, routerStrategyKey, routerStrategyKind, strategyFailureClasses, strategyTreeNeedsVariant, type RouterMember,
} from './model-group-setup.js';

const CHAT = 'fixture.chat';
const MESSAGES = 'fixture.messages';
const source = (groupId: string, publicModelId: string, clientDialectId: string) => ({ groupId, publicModelId, clientDialectId, enabled: true, listed: true });

const view: CompiledAddressesView = {
  sources: [
    source('one-chat', 'fixture-one', CHAT), source('one-messages', 'fixture-one', MESSAGES),
    source('two-chat', 'fixture-two', CHAT),
    source('off-chat', 'fixture-off', CHAT),
    source('nokey-chat', 'fixture-nokey', CHAT),
    source('three-messages', 'fixture-three', MESSAGES),
  ],
  sourceEdits: { 'off-chat': { enabled: false } }, entries: {}, problems: [],
  addresses: [
    { address: 'team/existing', clientDialectId: CHAT, groupId: 'admin-mg-existing', reviewedHolder: null, sourceGroupId: null, modelGroupId: 'existing', origin: 'added' },
    { address: 'fixture-one', clientDialectId: CHAT, groupId: 'one-chat', reviewedHolder: 'one-chat', sourceGroupId: 'one-chat', origin: 'reviewed' },
  ],
  modelGroups: [{ modelGroupId: 'existing', enabled: true, listed: true, origin: 'operator', addresses: [{ clientDialectId: CHAT, address: 'team/existing' }] }],
  modelGroupBodies: {},
  serving: { memberOnly: [], unaddressed: [] },
};
const groups: CompiledGroupView[] = view.sources.map((entry) => ({ ...entry, addressable: true, ...(entry.groupId === 'nokey-chat' ? { available: false } : {}) }));
const member = (modelId: string, formats: readonly string[]): RouterMember => ({
  modelId, known: true, groups: Object.fromEntries(formats.map((format) => [format, `${modelId}-${format}`])),
});

test('the model list joins each reviewed model\'s API formats and skips disabled Groups and ones without a key', () => {
  assert.deepEqual(routerChoices(view, groups), [
    { modelId: 'fixture-one', groups: { [CHAT]: 'one-chat', [MESSAGES]: 'one-messages' } },
    { modelId: 'fixture-three', groups: { [MESSAGES]: 'three-messages' } },
    { modelId: 'fixture-two', groups: { [CHAT]: 'two-chat' } },
  ]);
});


const customRow = (publicModelId: string, status: CustomModelRow['status'], reason?: string): CustomModelRow => ({
  publicModelId, origin: 'http://custom.invalid', upstreamModelId: 'invented-upstream', protocol: 'anthropic.messages', listed: true, status, ...(reason === undefined ? {} : { reason }),
});

test('a serving custom model is offered on its own protocol only, marked custom, and one that does not serve is not offered', () => {
  const choices = routerChoices(view, groups, [customRow('fixture-custom', 'served'), customRow('fixture-pending', 'pending')]);
  assert.deepEqual(choices.filter((choice) => choice.custom !== undefined), [
    { modelId: 'fixture-custom', groups: { 'anthropic.messages': '' }, custom: { available: true } },
  ]);
  assert.deepEqual(routerFormats([member('a', ['anthropic.messages', CHAT]), { ...choices.at(-1)!, known: true }]).shared, ['anthropic.messages']);
});

test('a saved custom member is named by its custom model and carries why the router skips it', () => {
  const rows = [customRow('fixture-custom', 'pending')];
  assert.deepEqual(routerMember(view, { customModel: 'fixture-custom' }, rows, { position: 1, customModel: 'fixture-custom', available: false, reason: 'qualification_required' }), {
    modelId: 'fixture-custom', groups: { 'anthropic.messages': '' }, known: true, custom: { available: false, reason: 'qualification_required' },
  });
  const gone = routerMember(view, { customModel: 'fixture-gone' }, rows);
  assert.equal(gone.known, false);
  const warnings = routerWarnings([member('a', ['anthropic.messages']), routerMember(view, { customModel: 'fixture-custom' }, rows,
    { position: 1, customModel: 'fixture-custom', available: false, reason: 'qualification_required' }), gone], 'team');
  assert.ok(warnings.some((warning) => warning.level === 'error' && /fixture-gone is no longer declared/u.test(warning.text)));
  assert.ok(warnings.some((warning) => warning.level === 'warning' && /fixture-custom is skipped.*qualification_required/u.test(warning.text)));
  const onlyCustom = routerWarnings([{ ...routerMember(view, { customModel: 'fixture-custom' }, [customRow('fixture-custom', 'served')]) }], 'team');
  assert.ok(onlyCustom.some((warning) => warning.level === 'error' && /catalogue model/u.test(warning.text)));
});


test('the internal id is a slug of the model ID, made unique', () => {
  assert.equal(routerInternalId('Team/Coding Fallback', []), 'team-coding-fallback');
  assert.equal(routerInternalId('  team//x..y_ ', []), 'team-x-y');
  assert.equal(routerInternalId('9lives', []), 'lives', 'an internal id starts with a letter');
  assert.equal(routerInternalId('team/x', ['team-x', 'team-x-2']), 'team-x-3');
  assert.equal(routerInternalId('123', []), '');
  assert.equal(routerInternalId('one-chat', reservedInternalIds(view)), 'one-chat-2', 'a reviewed Group id is reserved too');
  assert.ok(reservedInternalIds(view).includes('existing'));
  assert.match(routerInternalId(`a${'b'.repeat(300)}`, []), /^ab{199}$/u);
});

test('a model ID must be new, letters-bearing, spaceless and outside the built-in prefix', () => {
  assert.equal(routerIdProblem(view, ' '), 'Enter a model ID.');
  assert.equal(routerIdProblem(view, 'team/a b'), 'Use a model ID without spaces.');
  assert.match(routerIdProblem(view, 'AA/mine'), /aa\/ is kept for the built-in routers/u);
  assert.equal(routerIdProblem(view, 'fixture-one'), 'Another model already uses this ID.');
  assert.equal(routerIdProblem(view, 'team/existing'), 'Another model already uses this ID.');
  assert.equal(routerIdProblem(view, 'team/existing', 'existing'), '', 'editing keeps its own ID');
  assert.equal(routerIdProblem(view, '42'), 'Include at least one letter.');
  assert.equal(routerIdProblem(view, ' team/new '), '');
});

test('warnings name what each model lacks, and block what the gateway would refuse', () => {
  assert.deepEqual(routerWarnings([member('a', [CHAT, MESSAGES]), member('b', [CHAT])], 'team/x'), [
    { level: 'warning', text: `${MESSAGES} is left out: b doesn’t support it.` },
  ]);
  assert.deepEqual(routerWarnings([member('a', [CHAT, MESSAGES]), member('b', [CHAT])], 'team/x', [MESSAGES]), [
    { level: 'error', text: `Clients call team/x on ${MESSAGES}, but b doesn’t support it. Swap that model, or change routing for team/x on the Models tab first.` },
  ]);
  assert.deepEqual(routerWarnings([member('a', [CHAT]), member('b', [MESSAGES])], 'team/x').map((warning) => warning.level), ['error']);
  assert.deepEqual(routerWarnings([member('a', [CHAT])], 'team/x'), [{ level: 'warning', text: 'Add one more model. With one, there is nothing to fall back to.' }]);
  assert.deepEqual(routerWarnings([{ ...member('gone', [CHAT]), known: false }, member('b', [CHAT])], 'team/x'), [
    { level: 'error', text: 'gone is no longer in the catalogue. Remove it.' },
  ]);
});

test('the save button says the first thing in the way', () => {
  const ready = { idProblem: '', members: [member('a', [CHAT]), member('b', [CHAT])], warnings: [], strategyChosen: true, attempts: 2, maximumAttempts: 16 };
  assert.equal(routerSaveProblem(ready), '');
  assert.equal(routerSaveProblem({ ...ready, idProblem: 'Enter a model ID.' }), 'Enter a model ID.');
  assert.equal(routerSaveProblem({ ...ready, idProblem: 'Use a model ID without spaces.' }), 'Fix the model ID.');
  assert.equal(routerSaveProblem({ ...ready, strategyChosen: false }), 'Choose how it should pick a model.');
  assert.equal(routerSaveProblem({ ...ready, members: ready.members.slice(0, 1) }), 'Add at least two models.');
  assert.equal(routerSaveProblem({ ...ready, members: [member('a', [CHAT]), member('b', [MESSAGES])] }), 'Pick models that share an API format.');
  assert.equal(routerSaveProblem({ ...ready, warnings: [{ level: 'warning', text: 'fine' }, { level: 'error', text: 'blocked' }] }), 'blocked');
  assert.equal(routerSaveProblem({ ...ready, attempts: null, maximumAttempts: 8 }), 'Set attempts from 1 to 8.');
  assert.equal(routerSaveProblem({ ...ready, missingVariant: 'a' }), 'Choose the variant to rank a at.');
  assert.equal(routerSaveProblem({ ...ready, missingVariant: 'a', attempts: null }), 'Choose the variant to rank a at.', 'models before fallback settings');
  assert.equal(routerSaveProblem({ ...ready, qualifies: false }), 'No model qualifies for this strategy. Swap or add models.');
  assert.equal(routerSaveProblem({ ...ready, qualifies: true }), '');
});

const variant = (variantId: string, value: number | null, estimated = false): RankingVariant => ({
  variantId, effort: null, reasoning: false, intelligenceIndex: value === null ? null : { value, estimated }, costPerTask: null, timePerTask: null,
});

test('a model added under a ranking by the Intelligence Index starts at its only published variant, and otherwise waits for a choice', () => {
  assert.equal(initialRankingVariant([variant('fixture-default', 21.5), variant('fixture-off', null)]), 'fixture-default');
  assert.equal(initialRankingVariant([variant('fixture-low', 30), variant('fixture-high', 40)]), undefined, 'reasoning efforts are the operator\'s to choose');
  assert.equal(initialRankingVariant([variant('fixture-guess', 40, true)]), undefined, 'an estimated index is never ranked');
  assert.equal(initialRankingVariant([]), undefined);
  assert.equal(rankingVariantLabel(variant('fixture-high', 47.5)), 'fixture-high · Intelligence Index 47.5');
  assert.equal(rankingVariantLabel(variant('fixture-off', null)), 'fixture-off · no Intelligence Index');
  assert.equal(rankingVariantLabel(variant('fixture-guess', 40, true)), 'fixture-guess · estimated index 40, not ranked');
});




const strategy = (id: string, needsRankingVariant = false): CompiledModelGroupStrategy => ({ id, version: '2.0.0', needsMetadata: needsRankingVariant, needsRankingVariant, maximumNativeAttempts: 16 });
const ORDERED = strategy('model-group.ordered.v1');
const QUALITY = strategy('model-group.quality.v1', true);
const saved = (strategyRef: CompiledModelGroupBody['strategy'], rankingVariantId?: string): CompiledModelGroupBody => ({
  strategy: strategyRef, members: [{ sourceGroupIds: { [CHAT]: 'one-chat' }, ...(rankingVariantId === undefined ? {} : { rankingVariantId }) }],
  maxRequestNativeAttempts: 2, fallbackEligibleFailureClasses: [], enabled: true, listed: true,
});
const reviewed = (entry: CompiledModelGroupStrategy) => ({ reviewed: { modelGroupStrategyId: entry.id, modelGroupStrategyVersion: entry.version } });

const definition = (id: string, facts: Record<string, unknown>, errors: { path: string; code: string; message: string }[] = []) => ({
  id, errors, modelGroups: [], tree: { strategy: { pipeline: [] }, facts, fallbackEligibleFailureClasses: ['provider-unavailable'] },
});
const PRICED = definition('priced', { price: {} });
const INDEXED = definition('indexed', { intelligence: { metric: 'fixture-index.v1' } });
const BROKEN = definition('broken', {}, [{ path: '/strategy', code: 'fixture-code', message: 'fixture' }]);

test('strategy cards come in a fixed order, all of them pickable, and offer Custom only with config strategies', () => {
  const offered = [QUALITY, strategy('model-group.cost.v1'), ORDERED, strategy('model-group.fixture-new.v1')];
  const fresh = routerStrategyCards(offered, [], undefined);
  assert.deepEqual(fresh.map((card) => [card.key, card.kind, card.title]), [
    ['ordered', 'ordered', 'In order'], ['cost', 'cost', 'Cheapest'],
    ['quality', 'quality', 'Highest quality'], ['model-group.fixture-new.v1', null, 'model-group.fixture-new.v1'],
  ]);
  assert.equal(fresh.find((card) => card.key === 'quality')?.reviewed, QUALITY, 'a new router can rank by quality');
  const perTask = routerStrategyCards([strategy('model-group.time-per-task.v1', true), strategy('model-group.cost-per-task.v1', true), ORDERED], [], undefined);
  assert.deepEqual(perTask.map((card) => [card.key, card.title, card.description]), [
    ['ordered', 'In order', 'Tries them top to bottom. The next answers if one fails.'],
    ['cost-per-task', 'Lowest cost per task', 'The one that costs least per Intelligence Index task.'],
    ['time-per-task', 'Fastest per task', 'The one estimated to finish an Intelligence Index task soonest.'],
  ]);
  assert.equal(routerStrategyKey({ id: 'model-group.cost-per-task.v1' }), 'cost-per-task');
  assert.deepEqual(routerStrategyCards(offered, [PRICED], undefined).at(-1), { key: 'custom', kind: 'custom', title: 'Custom strategy', description: 'One your operator saved with the CLI or the gateway API.' });
  assert.equal(routerStrategyCards(offered, [BROKEN], undefined).length, fresh.length, 'a definition with errors offers no Custom card');
  assert.equal(routerStrategyCards(offered, [INDEXED], undefined).at(-1)?.key, 'custom', 'one that reads the Intelligence Index is offered too');
  assert.equal(routerStrategyCards([ORDERED], [], saved({ operator: 'gone' })).at(-1)?.key, 'custom', 'a saved config strategy stays visible');
  const later = { ...QUALITY, version: '3.0.0' };
  assert.equal(routerStrategyCards([QUALITY, later], [], saved(reviewed(later), 'high')).find((card) => card.key === 'quality')?.reviewed, later, 'a family keeps its saved version');
  assert.equal(routerStrategyKey(reviewed(QUALITY)), 'quality');
  assert.equal(routerStrategyKey({ operator: 'budget' }), 'custom');
  assert.equal(routerStrategyKind('model-group.fixture-new.v1'), null);
});

test('custom strategies without errors are pickable, say whether they read a variant, and narrow fallback to their own ceiling', () => {
  assert.equal(strategyTreeNeedsVariant(INDEXED.tree), true);
  assert.equal(strategyTreeNeedsVariant(PRICED.tree), false);
  assert.deepEqual(pickableCustomStrategies([PRICED, INDEXED, BROKEN]).map((entry) => entry.id), ['priced', 'indexed']);
  const offered = ['provider-unavailable', 'rate-limited', 'timeout'];
  assert.deepEqual(strategyFailureClasses(offered, PRICED.tree), ['provider-unavailable']);
  assert.deepEqual(strategyFailureClasses(offered), offered, 'a reviewed strategy offers the gateway\'s list');
});


test('fallback settings read as words, with prompts too long left off by default', () => {
  const offered = ['context-length-exceeded', 'provider-unavailable', 'rate-limited', 'timeout', 'transport-error'];
  assert.deepEqual(defaultFailureClasses(offered), ['provider-unavailable', 'rate-limited', 'timeout', 'transport-error']);
  assert.equal(fallbackSummary(['rate-limited', 'timeout'], 3), 'Falls back on rate limits and timeouts · up to 3 attempts');
  assert.equal(fallbackSummary(['rate-limited'], null), 'Falls back on rate limits');
  assert.equal(fallbackSummary([], 2), 'Never falls back: the first error goes straight back to the client.');
  assert.deepEqual(failureClassText('fixture-new'), { title: 'fixture-new', description: '', phrase: 'fixture-new' });
  assert.equal(autoAttempts(0), 2);
  assert.equal(autoAttempts(5), 5);
  assert.equal(autoAttempts(40), 16);
  assert.equal(parseAttempts(' 4 ', 16), 4);
  for (const bad of ['0', '17', '1.5', 'two', '']) assert.equal(parseAttempts(bad, 16), null, bad);
  assert.equal(parseAttempts('9', 8), null, 'capped by the strategy');
});
