import { singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { FidelityError, type FidelityDecision, type FidelityPolicy } from '@tokedex/core/ir';
import { CompiledGroupError } from '@tokedex/engine';
import { sealArtifact, type CompiledProviderConfiguration } from '@tokedex/provider-configuration';
import type { CatalogueContents } from '@tokedex/provider-configuration/catalogue-file';
import type * as RuntimeAuthority from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
import type * as TrustedComposition from '@tokedex/provider-runtime-assets/trusted-composition';
import { getCompiledProviderConfiguration } from '@tokedex/provider-runtime-assets/compiled-runtime-authority';
import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import * as z from 'zod';
import { testCatalogue } from '../../provider-configuration/src/catalogue-file.fixtures.js';
import { compileFixtureProviderConfiguration } from '../../provider-configuration/src/compiled-validation.fixtures.js';
import { ConfigurationError, NetworkError, ProviderError, Router, runTools, streamTools, tool, type ChatCallOptions, type ChatResponse, type RouterErrorData, type RunEvent, type ToolDef } from './index.js';
const COMPILED_PROVIDER_CONFIGURATION = getCompiledProviderConfiguration();

// No installed adapter both binds a Chat reasoning effort and carries the tools/effort pin, so the
// pinned case serves an authority drawn from the test catalogue: a Router given an explicit authority
// here validates and composes it under that catalogue's own registries. Routers on the bundled
// authority never read either, so every other case still serves the installed one.
vi.mock('@tokedex/provider-runtime-assets/compiled-runtime-authority', async (importOriginal) => {
  const { validateFixtureCompiled } = await import('../../provider-configuration/src/compiled-validation.fixtures.js');
  return { ...await importOriginal<typeof RuntimeAuthority>(), validateCompiledAuthority: (input: unknown) => validateFixtureCompiled(input) };
});
vi.mock('@tokedex/provider-runtime-assets/trusted-composition', async (importOriginal) => {
  const { validateFixtureCompiled } = await import('../../provider-configuration/src/compiled-validation.fixtures.js');
  const { testCatalogue: catalogue } = await import('../../provider-configuration/src/catalogue-file.fixtures.js');
  const { testCatalogueModelMetadata, testCatalogueRegistries } = await import('../../provider-runtime-assets/src/trusted-registries.fixtures.js');
  return {
    ...await importOriginal<typeof TrustedComposition>(),
    getInstalledComposition: () => ({ ...testCatalogueRegistries(catalogue()), modelMetadata: testCatalogueModelMetadata(catalogue()), validator: { validate: validateFixtureCompiled } }),
  };
});

// What tool workflows forward from their core call options into each
// served Chat call: the caller's fidelity policy, and its awaited admission
// of every candidate's decision before that candidate is dispatched. Every
// upstream is a Chat Completions fetch stub that counts what reaches it.

type Deployment = CompiledProviderConfiguration['deployments'][number];
type Group = CompiledProviderConfiguration['deploymentGroups'][number];

interface Served {
  readonly model: string;
  readonly credentials: Readonly<Record<string, string>>;
  readonly defaultMode: FidelityPolicy;
  /** A sealed authority serving only this Group; absent, the bundled one serves it. */
  readonly authority?: unknown;
}

const CHAT = 'openai.chat-completions';

// A stub Chat Completions upstream can serve it: environment credentials, no slots.
function stubbable(deployment: Deployment | undefined): deployment is Deployment {
  return deployment !== undefined && deployment.credentialResolverRef.kind === 'environment'
    && Object.keys(deployment.slotResolverRefs ?? {}).length === 0
    && deployment.operations.every((operation) => operation.providerDialectId === CHAT);
}

const credentialsOf = (members: readonly Deployment[]) => Object.fromEntries(members.map((deployment) => [deployment.credentialResolverRef.reference, 'fixture-key']));

/** The catalogue models these cases serve, each chosen by its traits rather than its name. */
function fixtures(source?: CatalogueContents) {
  const compiled = source?.compiled ?? COMPILED_PROVIDER_CONFIGURATION;
  const deployments = new Map(compiled.deployments.map((deployment) => [deployment.deploymentId, deployment]));
  const groups = new Map(compiled.deploymentGroups.map((group) => [group.groupId, group]));
  const modelGroups = compiled.modelGroups ?? [];
  const chatModelGroups = new Set(modelGroups.filter((modelGroup) => modelGroup.clientDialects.some((dialect) => dialect.clientDialectId === CHAT)).map((modelGroup) => modelGroup.publicModelId));
  const membersOf = (group: Group) => group.deploymentIds.map((id) => deployments.get(id));

  // A directly addressed Chat Group these helpers can drive over a stub:
  // structured output and function tools, either policy on request.
  const chatGroup = (accept: (group: Group, members: readonly Deployment[]) => boolean): Served | undefined => {
    for (const group of groups.values()) {
      const admission = singleWireOperation(group).fidelityAdmission;
      if (!group.enabled || group.clientDialectId !== CHAT || chatModelGroups.has(group.publicModelId)) continue;
      // An explicit authority may not serve the Router's own reserved addresses.
      if (source !== undefined && group.publicModelId.startsWith('aa/')) continue;
      if (!admission.requestModes.includes('strict') || !admission.requestModes.includes('best_effort')) continue;
      if (!group.capabilities.includes('output.json-schema') || !group.capabilities.includes('tools.function-roundtrip')) continue;
      const members = membersOf(group);
      if (!members.every(stubbable) || !accept(group, members)) continue;
      return { model: group.publicModelId, credentials: credentialsOf(members), defaultMode: admission.defaultMode, ...(source === undefined ? {} : { authority: alone(source, group, members) }) };
    }
    return undefined;
  };

  // A Chat ModelGroup whose every candidate the stub can serve with structured output.
  const chatModelGroup = (): Served | undefined => {
    for (const modelGroup of modelGroups) {
      const chat = modelGroup.clientDialects.find((dialect) => dialect.clientDialectId === CHAT);
      if (!modelGroup.enabled || chat === undefined || chat.candidates.length < 2) continue;
      const candidates = chat.candidates.map((candidate) => groups.get(candidate.groupId));
      if (!candidates.every((group) => group?.enabled === true && group.capabilities.includes('output.json-schema') && membersOf(group).every(stubbable))) continue;
      return { model: modelGroup.publicModelId, credentials: credentialsOf(candidates.flatMap((group) => membersOf(group!) as Deployment[])), defaultMode: 'strict' };
    }
    return undefined;
  };

  return {
    // Best-effort by default, with a reviewed loss a run can ask for: a reasoning
    // effort its one deployment has no binding for is dropped to the provider's default.
    lossy: chatGroup((group, members) => members.length === 1 && singleWireOperation(group).fidelityAdmission.defaultMode === 'best_effort'
      && singleWireOperation(group).fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === 'drop-unbound-reasoning-effort')),
    // Best-effort by default, pinning its reasoning effort to none whenever the
    // request carries tools or tool history: a loss every helper can reach.
    pinned: chatGroup((group, members) => members.length === 1 && singleWireOperation(group).fidelityAdmission.defaultMode === 'best_effort'
      && singleWireOperation(group).fidelityAdmission.degradationDecisions.some((decision) => decision.degradationId === 'pin-reasoning-effort-none-with-tools')),
    // Several members another attempt could reach.
    members: chatGroup((_group, members) => members.length > 1),
    modelGroup: chatModelGroup(),
  };
}

const skip = (served: Served | undefined, wanted: string) => served === undefined ? `no ${wanted} in this catalogue` : false;

/** The catalogue compiled again to serve only `group`, on its own members. */
function alone({ catalogue, tenantConfiguration, registries }: CatalogueContents, group: Group, members: readonly Deployment[]): unknown {
  const { revision: _revision, contentDigest: _digest, modelGroups: _groups, ...tenant } = tenantConfiguration;
  const ids = new Set(members.map((deployment) => deployment.deploymentId));
  return compileFixtureProviderConfiguration({
    catalogue, adapterRegistry: registries.adapter, behaviorContractRegistry: registries.behaviorContract,
    projectionContractRegistry: registries.projectionContract, routingStrategyRegistry: registries.routingStrategy,
    tenantConfiguration: sealArtifact('tenant-configuration.v1', { ...tenant, deploymentGroups: tenant.deploymentGroups.filter(({ groupId }) => groupId === group.groupId),
      deployments: tenant.deployments.filter(({ deploymentId }) => ids.has(deploymentId)) }),
  });
}

interface Reply {
  readonly content?: string;
  readonly toolCall?: string;
}

/** A Chat Completions upstream that answers each dispatch through `reply` and records its body. */
function upstream(reply: (body: Record<string, unknown>, index: number) => Reply = defaultReply) {
  const bodies: Record<string, unknown>[] = [];
  const signals: AbortSignal[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = JSON.parse(await request.text()) as Record<string, unknown>;
    bodies.push(body);
    signals.push(request.signal);
    const answer = reply(body, bodies.length - 1);
    return body['stream'] === true
      ? new Response(stream(answer), { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(completion(answer));
  }) as typeof fetch;
  return { fetch: fetchStub, bodies, signals };
}

// Structured output asks for JSON; anything else gets plain text.
function defaultReply(body: Record<string, unknown>): Reply {
  return { content: body['response_format'] === undefined ? 'done' : '{"answer":"ok"}' };
}

const toolCalls = (name: string) => [{ index: 0, id: 'call_fixture', type: 'function', function: { name, arguments: '{}' } }];

function completion(reply: Reply) {
  return {
    id: 'chatcmpl_fixture', object: 'chat.completion', created: 1, model: 'fixture-upstream',
    choices: [{
      index: 0,
      finish_reason: reply.toolCall === undefined ? 'stop' : 'tool_calls',
      message: { role: 'assistant', content: reply.content ?? null, ...(reply.toolCall === undefined ? {} : { tool_calls: toolCalls(reply.toolCall) }) },
    }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  };
}

function stream(reply: Reply): string {
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const chunk = (delta: unknown, finish: string | null) => frame({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-upstream', choices: [{ index: 0, delta, finish_reason: finish }] });
  return [
    chunk({ role: 'assistant', content: reply.content ?? '' }, null),
    ...(reply.toolCall === undefined ? [] : [chunk({ tool_calls: toolCalls(reply.toolCall) }, null)]),
    chunk({}, reply.toolCall === undefined ? 'stop' : 'tool_calls'),
    frame({ id: 'chatcmpl_fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture-upstream', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
    'data: [DONE]\n\n',
  ].join('');
}

/** A streamed run that ended in `run.failed`, carrying the typed error it reported. */
class RunFailed extends Error {
  constructor(readonly data: RouterErrorData) {
    super(data.message);
  }
}

/** Consumes the whole run, as a caller would, and returns its final response. */
async function finalOf(events: AsyncIterable<RunEvent | RunEvent<unknown>>): Promise<ChatResponse> {
  let final: ChatResponse | undefined;
  for await (const event of events) {
    if (event.type === 'run.failed') throw new RunFailed(event.error);
    if (event.type === 'run.completed') final = event.result.finalResponse;
  }
  assert.ok(final !== undefined, 'the run completed');
  return final;
}

const schema = z.object({ answer: z.string() });
const messages = [{ role: 'user' as const, content: 'ask' }];

interface HelperCall {
  readonly form: 'prompt' | 'options';
  readonly tools?: readonly ToolDef[];
  readonly outputSchema?: boolean;
  readonly reasoning?: { readonly effort: 'high' };
}

type Helper = (router: Router, model: string, call: ChatCallOptions, shape: HelperCall) => Promise<ChatResponse>;

// Each helper, by either overload; the response is the one the caller reads its decision from.
const HELPERS: readonly (readonly [string, Helper])[] = [
  ['runTools', async (router, model, call, { form, tools = [], outputSchema, reasoning }) => {
    const options = { model, tools: [...tools], ...(reasoning === undefined ? {} : { reasoning }) };
    if (outputSchema === true) {
      return (form === 'prompt'
        ? await runTools(router, 'ask', { ...options, outputSchema: schema }, call)
        : await runTools(router, { ...options, messages, outputSchema: schema }, call)).finalResponse;
    }
    return (form === 'prompt' ? await runTools(router, 'ask', options, call) : await runTools(router, { ...options, messages }, call)).finalResponse;
  }],
  ['streamTools', (router, model, call, { form, tools = [], outputSchema, reasoning }) => {
    const options = { model, tools: [...tools], ...(reasoning === undefined ? {} : { reasoning }) };
    if (outputSchema === true) {
      return finalOf(form === 'prompt'
        ? streamTools(router, 'ask', { ...options, outputSchema: schema }, call)
        : streamTools(router, { ...options, messages, outputSchema: schema }, call));
    }
    return finalOf(form === 'prompt' ? streamTools(router, 'ask', options, call) : streamTools(router, { ...options, messages }, call));
  }],
];

/** Records every decision it is asked to admit, then answers through `decide`. */
function admission(decide?: (decision: FidelityDecision, index: number) => FidelityDecision | void | Promise<FidelityDecision | void>) {
  const seen: FidelityDecision[] = [];
  return {
    seen,
    admitFidelity: (decision: FidelityDecision) => {
      seen.push(decision);
      return decide?.(decision, seen.length - 1);
    },
  };
}

const routerFor = (served: Served, server: ReturnType<typeof upstream>) => new Router({ fetch: server.fetch, credentials: served.credentials, ...(served.authority === undefined ? {} : { authority: served.authority }) });

// A veto shaped as a failure another member, Group or model would retry.
const retryableVetoes = () => [
  new ProviderError({ kind: 'Provider', subkind: 'ServiceUnavailable', statusCode: 503, provider: 'caller', model: 'caller', message: 'caller veto: unavailable' }),
  new ProviderError({ kind: 'Provider', subkind: 'RateLimit', statusCode: 429, provider: 'caller', model: 'caller', message: 'caller veto: rate limited' }),
  new NetworkError({ kind: 'Network', subkind: 'Timeout', provider: 'caller', model: 'caller', message: 'caller veto: timeout' }),
];

/** The call ended with `veto`: thrown as is, or, a typed one, as a streamed run's `run.failed`. */
function vetoedBy(veto: unknown) {
  return (error: unknown) => error === veto
    || (error instanceof RunFailed && veto instanceof Error && 'data' in veto && error.data.message === veto.message
      && error.data.kind === (veto.data as RouterErrorData).kind);
}

// A typed refusal: thrown, or reported by a streamed run as `run.failed`.
const refusedDecision = (error: unknown) => (error instanceof ConfigurationError || (error instanceof RunFailed && error.data.kind === 'Configuration'))
  && /admitFidelity/u.test(error.message);
const lossRefusal = (error: unknown) => (error instanceof FidelityError || error instanceof CompiledGroupError) && /reasoning/u.test(error.message);

async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

describe('Router helper fidelity admission', () => {
  const { lossy: LOSSY, members: MEMBERS, modelGroup: MODEL_GROUP } = fixtures();
  const { pinned: PINNED } = fixtures(testCatalogue());

  for (const [name, helper] of HELPERS) {

    // [fixture, call policy]: an omitted policy keeps the Group's own default.
    const POLICIES: readonly (readonly [string, Served | undefined, FidelityPolicy | undefined])[] = [
      ['best-effort Group, omitted', LOSSY, undefined],
      ['strict Group, omitted', MEMBERS, undefined],
      ['strict Group, explicit best_effort', MEMBERS, 'best_effort'],
    ];
    for (const [label, served, policy] of POLICIES) {
    }

    for (const timing of ['synchronous', 'asynchronous'] as const) {
      it.skipIf(skip(LOSSY, 'best-effort Chat Group'))(`${name}: a ${timing} veto dispatches nothing and rejects with the caller's error`, async () => {
        const server = upstream();
        const veto = new Error('admission-veto');
        const admit = admission(timing === 'synchronous' ? () => { throw veto; } : async () => { await settle(); throw veto; });
        await assert.rejects(helper(routerFor(LOSSY!, server), LOSSY!.model, { fidelity: 'strict', admitFidelity: admit.admitFidelity }, { form: 'prompt' }), (error) => error === veto);
        assert.equal(admit.seen.length, 1);
        assert.equal(server.bodies.length, 0);
      });
    }


    it.skipIf(skip(LOSSY, 'best-effort Chat Group'))(`${name}: a returned decision may restate it or raise it to strict`, async () => {
      const server = upstream();
      const restated = admission((decision) => structuredClone(decision));
      const same = await helper(routerFor(LOSSY!, server), LOSSY!.model, { admitFidelity: restated.admitFidelity }, { form: 'prompt' });
      assert.deepEqual(same.fidelity, restated.seen[0]);
      const raised = admission((decision) => ({ ...decision, policy: 'strict' }));
      const strict = await helper(routerFor(LOSSY!, server), LOSSY!.model, { admitFidelity: raised.admitFidelity }, { form: 'prompt' });
      assert.equal(raised.seen[0]!.policy, 'best_effort');
      assert.deepEqual(strict.fidelity, { ...raised.seen[0], policy: 'strict' });
      assert.equal(server.bodies.length, 2);
    });

    it.skipIf(skip(LOSSY, 'best-effort Chat Group'))(`${name}: a returned decision that weakens the policy or changes the decision is refused before dispatch`, async () => {
      const server = upstream();
      const changes: readonly ((decision: FidelityDecision) => FidelityDecision)[] = [
        (decision) => ({ ...decision, policy: 'best_effort' }),
        (decision) => ({ ...decision, providerProfileId: `${decision.providerProfileId}-other` }),
      ];
      for (const change of changes) {
        const admit = admission(change);
        await assert.rejects(helper(routerFor(LOSSY!, server), LOSSY!.model, { fidelity: 'strict', admitFidelity: admit.admitFidelity }, { form: 'prompt' }), refusedDecision);
        assert.equal(admit.seen.length, 1);
      }
      assert.equal(server.bodies.length, 0);
    });

    for (const [path, served] of [['another member', MEMBERS], ['another ModelGroup candidate', MODEL_GROUP]] as const) {
      it.skipIf(skip(served, path === 'another member' ? 'multi-member Chat Group' : 'Chat ModelGroup'))(`${name}: a retryable-shaped veto is terminal rather than reaching ${path}`, async () => {
        for (const veto of retryableVetoes()) {
          const server = upstream();
          // Only the first candidate is refused: a call that moved on would dispatch.
          const admit = admission((_decision, index) => { if (index === 0) throw veto; });
          await assert.rejects(helper(routerFor(served!, server), served!.model, { admitFidelity: admit.admitFidelity }, { form: 'prompt' }), vetoedBy(veto));
          assert.equal(admit.seen.length, 1, veto.message);
          assert.equal(server.bodies.length, 0, veto.message);
        }
      });
    }

    it(`${name}: a tools/effort pin is disclosed at best_effort and refused under strict before dispatch`, async () => {
      assert.ok(PINNED, 'the test catalogue serves a best-effort Chat Group with a tools/effort pin');
      const lookup = tool({ name: 'lookup', description: 'Looks it up.', parameters: z.object({ key: z.string() }), execute: () => assert.fail('no answer calls the tool') });
      const shape: HelperCall = { form: 'prompt', tools: [lookup] };
      const served = upstream();
      const admit = admission();
      const response = await helper(routerFor(PINNED!, served), PINNED!.model, { admitFidelity: admit.admitFidelity }, shape);
      assert.equal(served.bodies.length, 1);
      assert.equal(served.bodies[0]!['reasoning_effort'], 'none');
      assert.equal(response.fidelity?.policy, 'best_effort');
      assert.ok(response.fidelity?.degradations.some((loss) => loss.path === '$.reasoning.effort' && loss.action === 'approximate'), JSON.stringify(response.fidelity));
      assert.deepEqual(response.fidelity, admit.seen[0]);

      const strict = upstream();
      await assert.rejects(helper(routerFor(PINNED!, strict), PINNED!.model, { fidelity: 'strict' }, shape), lossRefusal);
      assert.equal(strict.bodies.length, 0);
    });

    it.skipIf(skip(LOSSY, 'best-effort Chat Group'))(`${name}: forwards the abort signal to the dispatched call`, async () => {
      const controller = new AbortController();
      let entered!: () => void;
      const arrived = new Promise<void>((resolve) => { entered = resolve; });
      const hanging = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = input instanceof Request ? input : new Request(input, init);
        entered();
        return await new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
        });
      }) as typeof fetch;
      const admit = admission();
      const call = helper(new Router({ fetch: hanging, credentials: LOSSY!.credentials }), LOSSY!.model, { signal: controller.signal, admitFidelity: admit.admitFidelity }, { form: 'prompt' });
      await arrived;
      controller.abort(new Error('caller-abort'));
      await assert.rejects(call);
      assert.equal(admit.seen.length, 1);
    });
  }

  for (const [name, helper] of HELPERS) {
    it.skipIf(skip(LOSSY, 'best-effort Chat Group with an unbound-effort loss'))(`${name}: a reviewed loss is admitted under best_effort and refused under strict before dispatch`, async () => {
      const shape: HelperCall = { form: 'prompt', reasoning: { effort: 'high' } };
      const lossy = upstream();
      const admit = admission();
      const response = await helper(routerFor(LOSSY!, lossy), LOSSY!.model, { admitFidelity: admit.admitFidelity }, shape);
      const decision = admit.seen[0]!;
      assert.equal(decision.policy, 'best_effort');
      assert.ok(decision.degradations.some((loss) => loss.path === '$.reasoning.effort'), JSON.stringify(decision));
      assert.deepEqual(response.fidelity, decision);
      assert.equal(lossy.bodies.length, 1);
      assert.equal(lossy.bodies[0]!['reasoning_effort'], undefined);

      const strict = upstream();
      const refused = admission();
      await assert.rejects(helper(routerFor(LOSSY!, strict), LOSSY!.model, { fidelity: 'strict', admitFidelity: refused.admitFidelity }, shape), lossRefusal);
      assert.equal(strict.bodies.length, 0);
    });

    it.skipIf(skip(LOSSY, 'best-effort Chat Group with an unbound-effort loss'))(`${name}: a returned decision can neither erase a loss nor raise a lossy decision to strict`, async () => {
      const shape: HelperCall = { form: 'options', reasoning: { effort: 'high' } };
      const server = upstream();
      const erased = admission((decision) => ({ ...decision, fidelity: 'native', degradations: [] }));
      await assert.rejects(helper(routerFor(LOSSY!, server), LOSSY!.model, { admitFidelity: erased.admitFidelity }, shape), refusedDecision);
      const raised = admission((decision) => ({ ...decision, policy: 'strict' }));
      await assert.rejects(helper(routerFor(LOSSY!, server), LOSSY!.model, { admitFidelity: raised.admitFidelity }, shape), lossRefusal);
      assert.equal(erased.seen.length + raised.seen.length, 2);
      assert.equal(server.bodies.length, 0);
    });


    it.skipIf(skip(LOSSY, 'best-effort Chat Group'))(`${name}: admits every tool-loop step, and a later veto stops that step and the tools after it`, async () => {
      let executions = 0;
      const lookup = tool({ name: 'lookup', description: 'Looks it up.', parameters: z.object({}), execute: () => { executions += 1; return 'found'; } });
      // Every dispatch asks for the tool again, so a dispatched vetoed step would run it.
      const server = upstream(() => ({ toolCall: 'lookup' }));
      const veto = new Error('later-veto');
      const admit = admission((_decision, index) => { if (index === 1) throw veto; });
      await assert.rejects(helper(routerFor(LOSSY!, server), LOSSY!.model, { admitFidelity: admit.admitFidelity }, { form: 'prompt', tools: [lookup] }), (error) => error === veto);
      assert.equal(admit.seen.length, 2);
      assert.equal(server.bodies.length, 1, 'only the accepted step was dispatched');
      assert.equal(executions, 1, 'only the accepted step ran its tool');
    });

    it.skipIf(skip(LOSSY, 'best-effort Chat Group'))(`${name}: admits the output-schema finalization call`, async () => {
      const server = upstream();
      const veto = new Error('finalization-veto');
      const admit = admission((_decision, index) => { if (index === 1) throw veto; });
      await assert.rejects(helper(routerFor(LOSSY!, server), LOSSY!.model, { admitFidelity: admit.admitFidelity }, { form: 'options', outputSchema: true }), (error) => error === veto);
      assert.equal(admit.seen.length, 2);
      assert.equal(server.bodies.length, 1);
      assert.equal(server.bodies[0]!['response_format'], undefined, 'the agent step, not the finalization, was dispatched');

      const accepted = upstream();
      const every = admission();
      await helper(routerFor(LOSSY!, accepted), LOSSY!.model, { admitFidelity: every.admitFidelity }, { form: 'options', outputSchema: true });
      assert.equal(every.seen.length, 2);
      assert.equal(accepted.bodies.length, 2);
    });
  }
});
