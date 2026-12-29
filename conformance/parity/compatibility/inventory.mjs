// Select the SDK checks from catalogue facts before observing the gateway
// or any SDK. Only an executed case gets a result for that deployment.
import assert from 'node:assert/strict';
import { deploymentOperation, memberSlice } from '@tokedex/provider-configuration/group-operations';
import { effortResolver, routeEfforts, routeMembers, attemptLimit, predecessors } from './routes.mjs';
import { caps, firstStep, ranking, tasks } from './requests.mjs';
import { outputLimited } from './recordings.mjs';

export const apis = {
  messages: 'anthropic.messages',
  responses: 'openai.responses',
  chat: 'openai.chat-completions',
};
export const policies = ['strict', 'best_effort'];

export const toolTurns = new Set(['tools', 'required', 'named', 'custom']);

export function checks(row) {
  return [row, ...(row.also ?? [])];
}

// Recorded state can change strict admission and disclosure on an otherwise
// identical route. Neither model names nor response content identify a case.
function replyState(body) {
  if (!body) return 'missing';
  if (Array.isArray(body.output)) {
    const reasoning = body.output.find((x) => x.type === 'reasoning');
    if (reasoning) return reasoning.encrypted_content ? 'encrypted' : 'reasoning';
  }
  if (Array.isArray(body.content)) {
    if (body.content.some((x) => x.type === 'redacted_thinking')) return 'redacted';
    const thinking = body.content.find((x) => x.type === 'thinking');
    if (thinking) return thinking.signature ? 'signed' : 'reasoning';
  }
  const message = body.choices?.[0]?.message;
  if (message?.reasoning || message?.reasoning_content || message?.reasoning_details) return 'reasoning';
  if (body.candidates?.[0]?.content?.parts?.some((p) => p.thoughtSignature)) return 'signed';
  return 'plain';
}

export function targets(input, routers, variants, recordings) {
  const definitions = new Map(input.behaviorContractDefinitions.map((d) => [d.behaviorContractId, d.capabilityId]));
  const members = new Map(input.deployments.map((d) => [d.deploymentId, d]));
  const domains = new Map(input.parameterDomainDefinitions.map((d) => [d.parameterDomainId, d.domain]));
  const admittedEfforts = effortResolver(domains);
  const groups = new Map(input.deploymentGroups.map((g) => [g.groupId, g]));
  const available = (d) => d?.enabled;
  const paths = [],
    exclusions = [];
  const record = (row, reason) => (reason ? exclusions.push({ ...row, reason }) : paths.push(row));
  for (const [api, dialect] of Object.entries(apis)) {
    const bindings = input.deploymentGroups.filter((g) => g.clientDialectId === dialect);
    for (const d of members.values()) {
      const entries = bindings.filter((g) => g.deploymentIds.includes(d.deploymentId));
      if (!entries.length) exclusions.push({ api, id: d.deploymentId, reason: 'No incoming API binding' });
      entries.forEach((g, index) => {
        const id = d.deploymentId + (index ? '@' + g.publicModelId : '');
        const efforts = admittedEfforts(g, d);
        const supports = new Set(deploymentOperation(d).effectiveBehaviorBindings.map((b) => definitions.get(b.behaviorContractId)));
        // A control can be advertised yet require an approximation on the
        // Group or the member. Split only the affected capability.
        const nonExact = new Set([deploymentOperation(d), memberSlice(g, d)].flatMap((operation) =>
          operation.effectiveBehaviorBindings
            .filter((b) => b.parameterBindings.some((p) =>
              p.parameterId === 'control.honoring' && !domains.get(p.parameterDomainId)?.values?.includes('EXACT'),
            ))
            .map((b) => definitions.get(b.behaviorContractId)),
        ));
        const { text, tool } = recordings(d);
        const textState = replyState(text);
        const toolState = replyState(tool);
        record(
          { api, id, address: g.publicModelId, group: g, member: d, efforts, supports, nonExact, textState, toolState },
          !available(d) ? 'Disabled deployment' : !g.enabled || !g.discovery?.listed ? 'Unlisted binding' : undefined,
        );
      });
    }
    for (const router of routers) {
      const selection = router.clientDialects.find((c) => c.clientDialectId === dialect);
      const pool = (selection?.candidates ?? [])
        .map(({ modelId, groupId }) => {
          const group = groups.get(groupId);
          assert.equal(group.clientDialectId, dialect);
          const serving = group.deploymentIds.map((id) => members.get(id)).filter(available);
          const memberEfforts = new Map(serving.map((member) => [member, admittedEfforts(group, member)]));
          const efforts = [...new Set([...memberEfforts.values()].flat())];
          return { group, variants: variants(modelId) ?? [], efforts, members: serving, memberEfforts };
        })
        .filter((p) => p.group.enabled && p.members.length);
      record(
        { api, id: router.publicModelId, address: router.publicModelId, router, pool },
        !router.enabled ? 'Disabled router' : !selection ? 'No incoming router binding' : undefined,
      );
    }
  }
  return { paths, exclusions };
}

const deployment = (d) => d.deploymentId;
const controls = ['rank', 'fallback', 'exclude', 'no-credentials'];

function deliveries(task) {
  if (task === 'late-error' || task === 'stream') return ['stream'];
  if (task === 'buffered' || task.startsWith('search-')) return ['create'];
  return ['create', 'stream'];
}

// A representative exercises a translation, never another deployment. Compare
// the capability in this request and its allowed losses at both the Group and
// member. A change to unrelated catalogue fields must not multiply the suite.
const related = {
  'late-error': 'stream',
  'reasoning-disabled': 'reasoning',
  upload: 'file',
  'hosted-none': 'search',
  'cached-none': 'cached',
  compact: 'history',
};
function directSelection(t, mode, task, form, seen) {
  if (task === 'buffered') return 'Deployment baseline';
  if (task.startsWith('search-')) return t.hosted ? 'Controlled search translation' : 'Hosted search';
  const has = (capability) => t.group.capabilities.includes(capability);
  // Namespace validation must precede both missing function support and
  // provider-specific tool choice requirements. Keep each such regression.
  const operation = deploymentOperation(t.member);
  const groupOperation = memberSlice(t.group, t.member);
  if (task === 'namespace' && (!has(caps.tools) || operation.requiresExplicitToolChoice)) return 'Namespace refusal';
  const capability = caps[related[task] ?? task];
  assert.ok(capability, 'Missing SDK capability for ' + task);
  const tools = capability.startsWith('tools.');
  const mixedTools = task === 'tools' && t.api === 'messages' && mode === 'best_effort';
  const fields = {
    'serial-tools': ['parallelToolCalls'],
    'signed-history': ['input'],
    'redacted-history': ['input'],
    history: ['input'],
    'json-object': ['text'],
    'json-schema': ['text'],
    'cache-breakpoint': ['promptCacheBreakpoint', 'promptCache'],
    reasoning: ['reasoning'],
    'reasoning-disabled': ['reasoning'],
    compact: ['contextManagement', 'input'],
    tools: mixedTools ? ['input', 'publicDialect.anthropicToolDeferral'] : ['input'],
  }[task] ?? (tools ? ['tools'] : capability.startsWith('input.') ? ['input'] : []);
  const policy = ({ fidelityAdmission: admission }) => {
    const approvals = mode === 'strict' ? [] : admission.degradationDecisions
      .filter((d) => d.clientDialectId === t.group.clientDialectId)
      .filter((d) => fields.includes(d.when.canonicalPath.split('.')[1]) || fields.includes(d.when.canonicalPath.slice(2)))
      .map((d) => [d.degradationId, d.resultContract.reportCode, d.action])
      .sort();
    return [admission.requestModes.includes(mode), approvals];
  };
  const wire = t.member.native?.messagesWire;
  const follow = toolTurns.has(task);
  const history = follow || capability === caps.history || task.endsWith('-history');
  const search = [caps.search, caps.cached, caps['hosted-choice']].includes(capability);
  const reasoning = capability === caps.reasoning;
  const effort = task === 'reasoning-disabled' ? 'none' : 'medium';
  const signature = t.api === 'chat' && ['signed', 'redacted'].includes(t.textState);
  // Some native Responses hosts include these controls without a separate binding.
  const implicit = !has(capability) && ['serial-tools', 'json-schema', 'json-object'].includes(task);
  const key = JSON.stringify([
    t.api, mode, task, form, operation.providerDialectId,
    // A group can offer a capability that this individual member lacks.
    has(capability), t.supports.has(capability), t.nonExact.has(capability), form === 'stream' && has(caps.stream),
    tools && has(caps.tools), tools && t.supports.has(caps.tools),
    tools && !!operation.requiresExplicitToolChoice,
    mixedTools && operation.maxToolDefinitions === 1,
    (tools || history || capability.startsWith('output.')) && wire?.toolChoice,
    task === 'serial-tools' && wire?.parallelToolUse,
    task.endsWith('-history') && wire?.thinkingBlock,
    search && t.supports.has(caps.search),
    (task === 'tools' || task === 'custom') && t.supports.has(caps['namespace-custom']),
    policy(groupOperation), policy(operation),
    reasoning && t.efforts.includes(effort), reasoning && t.efforts.length === 1,
    history && groupOperation.fidelityAdmission.defaultMode,
    // A shared wire does not imply interchangeable signatures or compaction
    // state. The continuation domain identifies which host can replay them.
    (history || signature) && operation.providerDialectId === 'anthropic.messages' && operation.continuationDomainId,
    (task === 'compact' || implicit) && operation.providerDialectId === 'openai.responses' && operation.continuationDomainId,
    t.textState, follow && t.toolState,
  ]);
  if (seen.has(key)) return;
  seen.add(key);
  return 'Capability representative';
}

// A path is one serving member at one permitted attempt number. The test
// controls which earlier members are available and observes the exact order
// separately. A refusal does not remove a member from the inventory.
function* cohorts(t, mode, seen) {
  const all = t.router ? t.pool.flatMap((g) => g.members) : [t.member];
  const medium = t.router && ranking(t, mode);
  const groupOf = new Map(t.pool?.flatMap((p) => p.members.map((d) => [d, p.group])));
  const scenarios = tasks(t).map((name) => {
    const retry = name.endsWith('-fallback');
    return { task: retry ? name.slice(0, -9) : name, retry };
  });
  if (t.router)
    for (const effort of routeEfforts(t))
      scenarios.push({ task: 'buffered', effort });
  for (const { task, effort, retry = false } of scenarios) {
    // Pricing belongs to the gateway. For hosted search, keep every
    // advertised binding even if the request is refused before dispatch.
    if (task === 'billing') continue;
    const selection = effort ? ranking(t, mode, effort)
      : task === 'reasoning-disabled' && t.router ? ranking(t, mode, 'none') : medium;
    const { ordered, unavailable, pools } = selection
      ? routeMembers(t, mode, effort, selection.eligible.slice(Number(task === 'exclude')), ranking)
      : { ordered: [] };
    const limit = t.router ? attemptLimit(t, ordered) : 1;
    if (retry && limit < 2) continue;
    if ((task === 'fallback' && limit < 2) || (task === 'exclude' && !limit)) continue;
    for (const form of deliveries(task)) {
      const direct = !t.router && directSelection(t, mode, task, form, seen);
      if (!t.router && !direct) continue;
      const suite = [];
      function add(kind, ready, member, failures = 0, order = ordered) {
        const path = kind === 'fallback' ? 'fallback-' + failures : kind;
        const route = member ? [path, member.providerApiId, member.deploymentId] : [path];
        const alias =
          failures && !controls.includes(task) && !['reasoning-disabled', 'late-error'].includes(task)
            ? task + '-fallback'
            : task;
        const base = ['gateway', t.api, mode, alias, t.id].join('/');
        const id = [base, ...(effort ? ['effort-' + effort] : []), ...route, form].join('/');
        // Isolated buffered rankings have the same request and ordered
        // readiness as the gateway's matching effort-specific probe.
        const origin = member && effort
          ? [base, 'effort-' + effort, 'via', ...ready.map(deployment)].join('/')
          : base;
        suite.push({
          id,
          origin,
          selection: direct || (member ? 'Routing path' : 'Router pool'),
          effort,
          t,
          mode,
          kind,
          task,
          form,
          ready,
          member,
          ordered: order,
          groupOf,
          unranked: unavailable?.has(member),
          failures,
          retry: failures > 0,
        });
      }
      if (!t.router) add('direct', all, t.member);
      else if (task === 'no-credentials') add(task, []);
      else {
        const ready = task === 'exclude' ? all.filter((d) => !selection.eligible[0].members.includes(d)) : all;
        add('pool', ready, undefined, Number(task === 'fallback' || retry));
        // Every ranked member can be first when earlier credentials are unavailable.
        if (!retry && (task === 'buffered' || (task === 'reasoning-disabled' && form === 'create'))) {
          for (const d of unavailable) add('primary', [d], d);
          for (const order of pools) {
            const depth = attemptLimit(t, order);
            for (const [i, d] of order.entries()) {
              add('primary', [d], d, 0, order);
              for (let n = 1; n < depth && n <= i; n++) {
                const prior = predecessors(order, groupOf, d, n, undefined, t.router, effort);
                if (prior.length === n) add('fallback', [...prior, d], d, n, order);
              }
            }
          }
        }
      }
      yield suite;
    }
  }
}

// A pool's earlier members can lack e.g. PDF support. Prefer predecessors
// that really accepted this same single-member probe. Never change the ID,
// the target, or the number of checks based on observed compatibility.
export function arrangeFallback(row, observed) {
  // Additional effort probes have explicit predictions per member.
  // An unexpected refusal must fail instead of shortening the route.
  if (row.effort) return { ...row, attempts: row.ready.map(deployment) };
  const before = predecessors(row.ordered, row.groupOf, row.member, row.failures, observed, row.t.router);
  const accepted = before.filter((d) => observed.has(deployment(d)));
  const missing = row.failures - accepted.length;
  const ready = [...before, row.member];
  const attempts = [...accepted, ...(observed.has(deployment(row.member)) ? [row.member] : [])].map(deployment);
  return { ...row, ready, attempts, unavailable: missing > 0 };
}

export { languages } from './selection.mjs';

// Within one target and policy, the full-pool text request already asks
// for medium reasoning. One hosted search can prove three independent claims.
// Group only these single-turn probes with identical inputs and replay
// behaviour. Keep every individual check ID, even across batch boundaries.
function executions(t, mode, seen) {
  const shared = new Map();
  const groups = [];
  for (const suite of cohorts(t, mode, seen)) {
    const keep = [];
    for (const row of suite) {
      const text = !row.retry && row.kind === 'pool' && ['buffered', 'stream', 'reasoning', 'rank'].includes(row.task);
      const hosted = ['search-execution', 'search-answer', 'search-citation'].includes(row.task);
      if (text || hosted) {
        // The same medium-effort request can exercise a complete answer
        // or an output limit. Include every eligible member before dispatch.
        const limited = text && row.ordered.some((d) =>
          outputLimited(row.task, deploymentOperation(d).providerDialectId.split('.')[1]),
        );
        const key = JSON.stringify([row.kind, row.failures, limited, firstStep(row), row.ready.map(deployment)]);
        const previous = shared.get(key);
        if (previous) {
          (previous.also ??= []).push(row);
          continue;
        }
        shared.set(key, row);
      }
      keep.push(row);
    }
    if (keep.length) groups.push(keep);
  }
  return groups;
}

// A Group's permission to translate search cannot stand in for a member's.
// Keep the explicit Group-only refusal separate from an admitted translation.
function searchOmission(t, task) {
  const group = memberSlice(t.group, t.member).fidelityAdmission;
  const member = deploymentOperation(t.member).fidelityAdmission;
  const rule = (policy, id) => policy.degradationDecisions.find((d) =>
    d.clientDialectId === t.group.clientDialectId && d.degradationId === id && d.action === 'approximate',
  );
  const explicit = 'translate-hosted-web-search-explicit';
  const translations = task === 'cached' ? ['translate-cached-web-search'] : ['translate-hosted-web-search', explicit];
  for (const id of translations) {
    const code = rule(group, id)?.resultContract.reportCode;
    if (code && rule(member, id)?.resultContract.reportCode === code &&
        [group, member].every((p) => p.requestModes.includes('best_effort'))) return { disclosure: code };
  }
  if (task === 'search' && rule(group, explicit) && !t.supports.has(caps.search) && !translations.some((id) => rule(member, id)))
    return { refused: true };
}

// A handful of omission probes compare the unconfigured SDK directly with
// an explicit best-effort gateway request. Pick them from catalogue facts
// before replay so a failure cannot silently change which request was chosen.
function omissionControl(row, seen) {
  if (row.mode !== 'best_effort') return;
  const { t, task, form, kind } = row;
  const compactDomain = task === 'compact' && kind === 'direct' ? deploymentOperation(t.member).continuationDomainId : undefined;
  const searchTask = task === 'search' || task === 'cached';
  const search = searchTask && kind === 'direct' && form === 'create' ? searchOmission(t, task) : undefined;
  const key = [t.api, task, form, compactDomain, search?.refused].join('/');
  if (seen.has(key)) return;
  if (kind === 'pool' && task === 'fallback') {
    // Retry under the original policy with another provider available.
    if (row.ordered.length < 2) return;
  } else if (searchTask) {
    if (!search) return;
  } else {
    if (kind !== 'direct' || form !== 'create') return;
    const approved = {
      custom: 'custom-tool-as-string-function-explicit',
      compact: 'drop-foreign-reasoning-replay',
      'signed-history': 'drop-foreign-reasoning-replay',
      'redacted-history': 'drop-foreign-reasoning-replay',
    }[task];
    if (approved) {
      const operation = memberSlice(t.group, t.member);
      if (task === 'compact' && operation.providerDialectId !== 'openai.responses') return;
      const admission = operation.fidelityAdmission;
      if (!admission.degradationDecisions.some((d) =>
        d.clientDialectId === t.group.clientDialectId && d.degradationId === approved && ['approximate', 'omit'].includes(d.action),
      )) return;
    } else if (task !== 'tools' || !t.supports.has(caps.tools)) return;
  }
  seen.add(key);
  return { ...row, id: row.id + '/omitted-policy', omitPolicy: true, selection: 'SDK default', searchOmission: search };
}

// A focused run executes exactly the requested assertion, even if a full
// run shares its request. Fallback ranking needs only the earlier primary
// observations in the same cohort. Never publish those as SDK comparisons.
export function focusedCase(rows, id) {
  const selected = rows.flatMap(checks).find((row) => row.id === id);
  if (!selected) return;
  const row = { ...selected, also: undefined };
  if (row.kind === 'fallback' && !row.effort) {
    row.probes = rows.filter((p) => p.kind === 'primary' && p.t === row.t && p.mode === row.mode &&
      p.task === row.task && p.form === row.form && !p.effort &&
      p.ordered.indexOf(p.member) <= row.ordered.indexOf(row.member));
    assert.ok(row.probes.some((p) => p.member === row.member), 'missing fallback prerequisite');
  }
  return row;
}

// Ranking a router examines a pool even for one ready member. Account
// for the larger batches and retries without splitting dependent probes.
export function partitions(entries, count) {
  const loads = Array(count).fill(0);
  const groups = loads.map(() => []);
  const weighted = Array.from(entries, (entry) => ({
    entry,
    weight: entry[1].reduce((total, row) => {
      assert.ok(Number.isSafeInteger(row.failures) && row.failures >= 0, 'Invalid fallback depth for ' + row.id);
      return total + (row.kind === 'direct' ? 1 : 8 + row.failures);
    }, 0),
  }));
  for (const { entry, weight } of weighted.sort((a, b) => b.weight - a.weight)) {
    const index = loads.indexOf(Math.min(...loads));
    groups[index].push(entry);
    loads[index] += weight;
  }
  return groups;
}

// Bound memory even when a new deployment adds thousands of combinations.
// Keep related primary and fallback probes together in one batch.
export function* batches(data, size = 96) {
  let batch = [];
  const seen = new Set(), omissions = new Set();
  // Only the representative choice uses lexical order. The router's
  // candidate order and its retry ceilings remain exactly as authored.
  const paths = [...data.paths].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const t of paths)
    for (const mode of policies)
      for (const suite of executions(t, mode, seen)) {
        if (batch.length && batch.length + suite.length > size) {
          yield batch;
          batch = [];
        }
        batch.push(...suite);
        for (const row of suite) {
          const control = omissionControl(row, omissions);
          if (control) batch.push(control);
        }
      }
  if (batch.length) yield batch;
}
