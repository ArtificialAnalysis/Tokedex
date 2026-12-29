import { memberSlice, singleWireOperation } from '@tokedex/provider-configuration/group-operations';
import { canonicalJson, type JsonValue, type CompiledOperationContract, type ParameterDomainDefinition } from '@tokedex/provider-configuration';
import type { CatalogueRuntime } from '@tokedex/provider-configuration/catalogue-file';
import { inParameterDomain } from '@tokedex/provider-configuration/behavior-coverage';
import { SHARED_FALLBACK_TARGET_PARAMETERS } from '@tokedex/provider-configuration/provider-managed-fallback';
import { memberProofRoute } from '../../integration/endpoint/targets/member-proof-authority.ts';
import { compiledRequestBehaviorBindings, TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID } from '@tokedex/engine';
import { decodeChatSdkRequest, decodeRequest } from '@tokedex/codecs/openai-chat';

// These are witnessed by execution lanes, not assignments supplied by a caller.
const codeOwnedParameters = new Set<string>([
  ...SHARED_FALLBACK_TARGET_PARAMETERS, 'control.honoring',
  'continuation.signed-state-kind', 'continuation.provider-state-kind',
  'prompt-cache.mode', 'prompt-cache.ttl', 'prompt-cache.breakpoint-placement',
  'prompt-cache.breakpoint-count',
]);
const callerRequired = (parameter: { required: boolean; parameterId: string }): boolean =>
  parameter.required && !codeOwnedParameters.has(parameter.parameterId);

type ObjectValue = { [key: string]: JsonValue };
const isObjectValue = (value: JsonValue | undefined): value is ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value);
export interface Intent {
  revision: number;
  alternatives?: Intent[];
  shape?: {
    dialect: string;
    operation: string;
    nativeOperation: string;
    transport: Record<'requestContractId' | 'responseContractId' | 'streamContractId' | 'replayContractId', string>;
    parameterIds: string[];
    prerequisiteParameterIds: string[];
  };
  capability?: string;
  request: string;
  assertions: string[];
  calls: number;
}
const chatShape: NonNullable<Intent['shape']> = {
  dialect: 'openai.chat-completions', operation: 'chat.completions', nativeOperation: 'openai.chat-completions.create',
  transport: { requestContractId: 'openai.chat-completions.request.v1', responseContractId: 'openai.chat-completions.response.v1', streamContractId: 'openai.chat-completions.stream.v1', replayContractId: 'openai.chat-completions.replay.v1' },
  parameterIds: [], prerequisiteParameterIds: [],
};
function basicNative(dialect: string, operation: string, requestVersion: number, request: string): Intent {
  return {
    revision: 1, calls: 1, request,
    assertions: ['Nonempty answer satisfies READY request; no protocol failure'],
    shape: {
      dialect, operation, nativeOperation: `${dialect}.create`,
      transport: { requestContractId: `${dialect}.request.v${requestVersion}`, responseContractId: `${dialect}.response.v1`, streamContractId: `${dialect}.stream.v1`, replayContractId: `${dialect}.replay.v1` },
      parameterIds: [], prerequisiteParameterIds: [],
    },
  };
}
export function intentForDialect(intent: Intent | undefined, dialect: string): Intent | undefined {
  if (!intent) return undefined;
  const { alternatives, ...primary } = intent;
  return primary.shape?.dialect === dialect ? primary : alternatives?.find((entry) => entry.shape?.dialect === dialect);
}
// Executable scenarios, not provider facts: the binding and admitted decision
// below must independently authorize each scenario on the selected route.
export const toolControlScenarios = [
  { kind: 'chat.tools.named-function-choice', capability: 'tools.named-function-choice', feature: 'operational.named-tool-choice', path: '$.toolChoice', code: 'provider.degradation.tools.named_choice_unhonoured', control: { tool_choice: { type: 'function', function: { name: 'lookup_code' } } } },
  { kind: 'chat.tools.required-choice', capability: 'tools.required-choice', feature: 'operational.required-tool-choice', path: '$.toolChoice', code: 'provider.degradation.tools.required_choice_unhonoured', control: { tool_choice: 'required' } },
  { kind: 'chat.tools.parallel-calls-disabled', capability: 'tools.parallel-calls-disabled', feature: 'operational.parallel-tool-calls-false', path: '$.parallelToolCalls', code: 'provider.degradation.tools.parallel_false_unhonoured', control: { parallel_tool_calls: false } },
] as const;
export interface CellFidelity { fidelity: 'strict' | 'best_effort'; expectedLoss?: string }
export function toolControlBody(kind: string): Record<string, unknown> {
  const scenario = toolControlScenarios.find((entry) => entry.kind === kind);
  return scenario ? { tools: [{ type: 'function', function: { name: 'lookup_code', description: '', strict: false, parameters: { type: 'object', properties: { item: { type: 'string' } } } } }], ...scenario.control } : {};
}
export function parameterCellRequest(kind: string, model: string, parameters: ObjectValue): Record<string, unknown> {
  const effort = parameters['reasoning.effort'];
  return {
    model, messages: [{ role: 'user', content: kind === 'behavior.openai.chat-completions.reasoning.v1' ? 'What is 17 + 25? Reply with only 42.' : 'Reply with READY.' }],
    max_completion_tokens: 2048, stream: false,
    ...(isObjectValue(effort) && effort.state === 'explicit' ? { reasoning_effort: effort.value } : {}),
    ...toolControlBody(kind),
  };
}
export const intents: Readonly<Record<string, Intent>> = {
  ...Object.fromEntries(toolControlScenarios.map((scenario) => [scenario.kind, {
    shape: { ...chatShape, parameterIds: ['control.honoring'] }, revision: 1, capability: scenario.capability, calls: 1,
    request: 'Reply with READY. Exercise the assigned tool control with a declared lookup_code function.',
    assertions: ['Provider-bound tool control is unchanged', 'Best-effort echo and fidelity report disclose exactly the admitted operational loss', 'Completed provider and gateway answers satisfy READY'],
  }])),
  'basic-response': { shape: chatShape, revision: 1, calls: 1, request: 'Reply with READY.', assertions: ['Nonempty answer satisfies READY request; no protocol failure'], alternatives: [
    basicNative('anthropic.messages', 'chat.completions', 2, 'Send one user message containing Reply with READY. and a positive max_tokens; require a nonempty text content block.'),
    basicNative('google.generate-content', 'chat.completions', 2, 'Send one user contents entry with a text part containing Reply with READY.; require nonempty candidate text.'),
    basicNative('openai.responses', 'responses', 1, 'Send input containing Reply with READY.; require a completed response with nonempty output text.'),
    // No public client speaks these: the cell posts its proof lane's body, and the gateway sends the native one.
    basicNative('bedrock.converse', 'chat.completions', 1, 'Send one user message with a text content block containing Reply with READY.; require nonempty output message text.'),
    basicNative('cohere.chat', 'chat.completions', 1, 'Send one user message containing Reply with READY.; require nonempty message text.'),
  ] },
  'behavior.chat.history.v1': { shape: chatShape, revision: 1, capability: 'conversation.history', calls: 1, request: 'Supply user history assigning ORCHID and assistant acknowledgement; ask for the codeword.', assertions: ['Answer recalls ORCHID from supplied history'] },
  'behavior.openai.chat-completions.streaming.v1': { shape: chatShape, revision: 1, capability: 'streaming.lifecycle', calls: 1, request: 'Reply READY with streaming enabled.', assertions: ['Incremental events parse, terminal lifecycle completes, assembled answer satisfies request'] },
  'behavior.openai.chat-completions.function-roundtrip.v1': { shape: chatShape, revision: 1, capability: 'tools.function-roundtrip', calls: 2, request: 'Declare lookup_code(item), request sample, supply ORCHID using returned call identity, then request final answer using admitted history.', assertions: ['Declared function and arguments match', 'Result identity matches returned call identity', 'Final answer uses ORCHID; no protocol failure'] },
  'behavior.openai.chat-completions.reasoning.v1': { shape: { ...chatShape, parameterIds: ['reasoning.effort'] }, revision: 1, capability: 'reasoning.control', calls: 1, request: 'Ask 17 + 25 with exactly the assigned reasoning.effort, omitting only for tagged omission.', assertions: ['Effort accepted; answer 42; no protocol failure', 'No visible reasoning or monotonicity requirement; invisible output does not imply absent internal reasoning'] },
};
const canonical = (value: unknown): string => canonicalJson(JSON.parse(JSON.stringify(value)) as JsonValue);
const compareId = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

function declaredDomain(binding: Operation['effectiveBehaviorBindings'][number], requirement: { parameterId: string }, domains: ReadonlyMap<string, ParameterDomainDefinition>): ParameterDomainDefinition['domain'] | undefined {
  const parameter = binding.parameterBindings.find((entry) => entry.parameterId === requirement.parameterId);
  return parameter ? domains.get(parameter.parameterDomainId)?.domain : undefined;
}

function lowestDeclaredValue(domain: ParameterDomainDefinition['domain']): JsonValue | undefined {
  if (domain.kind === 'enum') return domain.values[0];
  if (domain.kind === 'integer-range') return domain.minimum;
  return undefined;
}

const requiredReasoning = (definition: CatalogueRuntime['compiled']['behaviorContractDefinitions'][number] | undefined) =>
  definition?.parameterRequirements.filter((entry) => entry.required && entry.parameterId === 'reasoning.effort') ?? [];

function requiredParameterAssignments(bindings: Operation['effectiveBehaviorBindings'], contracts: ReadonlyMap<string, CatalogueRuntime['compiled']['behaviorContractDefinitions'][number]>, domains: ReadonlyMap<string, ParameterDomainDefinition>, report: (reason: string) => void): { parameters: ObjectValue; refused: boolean } {
  const parameters: ObjectValue = {};
  const requiredDomains = new Map<string, string>();
  const reported = new Set<string>();
  const refuse = (reason: string): void => { if (!reported.has(reason)) { reported.add(reason); report(reason); } };
  for (const binding of bindings) {
    for (const requirement of requiredReasoning(contracts.get(binding.behaviorContractId))) {
      const domain = declaredDomain(binding, requirement, domains);
      if (!domain) { refuse(`Required parameter lacks same-binding domain: ${requirement.parameterId}`); continue; }
      const identity = canonical(domain);
      const previous = requiredDomains.get(requirement.parameterId);
      if (previous !== undefined && previous !== identity) { refuse(`Conflicting required parameter domains: ${requirement.parameterId}`); continue; }
      requiredDomains.set(requirement.parameterId, identity);
      const value = lowestDeclaredValue(domain);
      if (value === undefined) { refuse(`Unsupported or empty required parameter domain: ${requirement.parameterId}`); continue; }
      parameters[requirement.parameterId] = { state: 'explicit', value };
    }
  }
  return { parameters, refused: reported.size > 0 };
}

export function domainValues(domain: ParameterDomainDefinition['domain'], optional: boolean): ObjectValue[] {
  const values = domain.kind === 'enum' ? domain.values : domain.kind === 'integer-range' ? [domain.minimum, domain.minimum + Math.floor((domain.maximum - domain.minimum) / domain.step / 2) * domain.step, domain.minimum + Math.floor((domain.maximum - domain.minimum) / domain.step) * domain.step] : [];
  return [...(optional ? [{ state: 'omitted' }] : []), ...new Map(values.map((value) => [canonical(value), { state: 'explicit', value }])).values()];
}

interface ObligationTarget { dialect: string; operation?: string }
type Operation = CatalogueRuntime['compiled']['deployments'][number]['operations'][number];
type AdapterOperation = CatalogueRuntime['registries']['adapter']['manifests'][number]['operations'][number];

/** One admission boundary for offline planning and recording-cover proposals. */
export function capabilityObligations(runtime: CatalogueRuntime, definitions: Readonly<Record<string, Intent>> = intents) {
  const contracts = new Map([...runtime.registries.behaviorContract.behaviorContracts, ...runtime.compiled.behaviorContractDefinitions].map((entry) => [entry.behaviorContractId, entry]));
  const domains = new Map([...runtime.registries.behaviorContract.parameterDomains, ...runtime.compiled.parameterDomainDefinitions].map((entry) => [entry.parameterDomainId, entry]));
  /** Exact intent prerequisites plus implicit controls read by request admission. */
  function cellBindings(operation: Operation, kind: string): Set<string> | undefined {
    if (!definitions[kind]) return undefined;
    const selected = new Set<string>();
    function include(id: string): void {
      if (selected.has(id)) return;
      selected.add(id);
      contracts.get(id)?.requiredBehaviorContractIds.forEach(include);
    }
    if (kind !== 'basic-response') include(kind);
    for (const binding of operation.effectiveBehaviorBindings) {
      const definition = contracts.get(binding.behaviorContractId);
      if (!definition) return undefined;
      if (kind === 'basic-response' && requiredReasoning(definition).length > 0) include(binding.behaviorContractId);
    }
    return selected;
  }
  function admission(operation: Operation, adapterOperation: AdapterOperation | undefined, report: (reason: string) => void) {
    return (intent: Intent | undefined): boolean => {
      const shape = intentForDialect(intent, operation.providerDialectId)?.shape;
      if (!shape) return false;
      const genericOperation = operation.providerDialectId === shape.dialect && operation.operationId === shape.operation;
      if (!genericOperation) return false;
      const operationKnown = genericOperation && operation.nativeOperationId === shape.nativeOperation && adapterOperation?.providerDialectId === operation.providerDialectId && adapterOperation.nativeOperationIds.includes(operation.nativeOperationId);
      if (genericOperation && !operationKnown) report(`Unsupported native operation or adapter mismatch: operation=${operation.nativeOperationId}, adapterDialect=${adapterOperation?.providerDialectId ?? 'unresolved'}, adapterOperations=${adapterOperation?.nativeOperationIds.join(',') ?? 'unresolved'}`);
      const transportKnown = (['requestContractId', 'responseContractId', 'streamContractId', 'replayContractId'] as const).every((field) => {
        const expected = shape.transport[field];
        const known = operation[field] === expected && adapterOperation?.[field] === expected;
        if (!known) report(`Unsupported transport ${field}: operation=${operation[field]}, adapter=${adapterOperation?.[field] ?? 'unresolved'}; expected=${expected}`);
        return known;
      });
      return operationKnown && transportKnown;
    };
  }
  function enumerate(target: ObligationTarget, operation: Pick<CompiledOperationContract, 'effectiveBehaviorBindings' | 'fidelityAdmission'>, emit: (kind: string, parameters: ObjectValue, mapped: boolean) => void, gap: (target: unknown, reason: string) => void, native = false, accepts: (intent: Intent | undefined) => boolean = () => false): void {
    const bindings = operation.effectiveBehaviorBindings;
    // Engine admission does not exercise reasoning.control when no control is
    // stated. Its required effort binding does not require callers to opt in.
    // Other controls remain closed until their omission semantics are mapped.
    const requiredParameters = bindings.some((binding) => {
      const definition = contracts.get(binding.behaviorContractId);
      return definition?.parameterRequirements.some((parameter) => {
        const domain = declaredDomain(binding, parameter, domains);
        return callerRequired(parameter) && !(definition.capabilityId === 'reasoning.control' && parameter.parameterId === 'reasoning.effort'
          && (domain?.kind === 'enum' && domain.values.length > 0 || domain?.kind === 'integer-range'));
      });
    });
    const effortDomains = bindings
      .filter((binding) => contracts.get(binding.behaviorContractId)?.capabilityId === 'reasoning.control')
      .flatMap((binding) => binding.parameterBindings.filter((parameter) => parameter.parameterId === 'reasoning.effort'))
      .map((parameter) => domains.get(parameter.parameterDomainId)?.domain);
    const effortValues = [...new Set(effortDomains.flatMap((domain) => domain?.kind === 'enum' ? domain.values : []))]
      .filter((value) => effortDomains.every((domain) => domain !== undefined && inParameterDomain(value, domain)));
    // A target that admits no effort but none, or admits none and pins it for
    // tools, takes tools only with that explicit off switch. Bare replay cannot
    // borrow best-effort pinning or an explicit-effort witness.
    const toolsRequireEffort = (effortValues.length === 1 && effortValues[0] === 'none')
      || (effortValues.includes('none') && operation.fidelityAdmission.degradationDecisions
        .some((decision) => decision.degradationId === TOOLS_REQUIRE_EFFORT_NONE_DEGRADATION_ID));
    const { parameters, refused } = requiredParameterAssignments(bindings, contracts, domains, (reason) => gap(target, reason));
    emit('basic-response', parameters, native && accepts(definitions['basic-response']) && !refused);
    function supported(id: string, seen = new Set<string>(), prerequisite = false): boolean {
      const definition = contracts.get(id);
      const intent = definitions[id];
      const binding = bindings.find((binding) => binding.behaviorContractId === id);
      if (seen.has(id) || !definition || !intent || !intent.request.trim() || !intent.assertions.length || !intent.assertions.every((assertion) => assertion.trim()) || intent.calls <= 0 || definition.capabilityId !== intent.capability || definition.semanticOperationId !== target.operation || !binding) return false;
      const shape = intent.shape;
      if (!shape || !accepts(intent) || shape.dialect !== target.dialect || shape.operation !== target.operation) return false;
      const parameters = (prerequisite ? shape.prerequisiteParameterIds : shape.parameterIds).slice().sort(compareId);
      if (canonical(binding.parameterBindings.map((entry) => entry.parameterId).sort(compareId)) !== canonical(parameters) || canonical(definition.parameterRequirements.map((entry) => entry.parameterId).sort(compareId)) !== canonical(parameters)) return false;
      return definition.requiredBehaviorContractIds.every((ref) => supported(ref, new Set([...seen, id]), true));
    }
    for (const binding of bindings) {
      const kind = binding.behaviorContractId;
      const definition = contracts.get(kind);
      const reasoning = definitions[kind]?.shape?.parameterIds.length === 1;
      const eligible = native && supported(kind);
      emit(kind, {}, eligible && !requiredParameters && definition?.parameterRequirements.length === 0
        && !(definition.capabilityId === 'tools.function-roundtrip' && toolsRequireEffort));
      for (const parameter of binding.parameterBindings) {
        const domain = domains.get(parameter.parameterDomainId);
        if (!domain) { gap({ target, parameter }, 'Unresolved parameter domain'); continue; }
        const requirement = definition?.parameterRequirements.find((entry) => entry.parameterId === parameter.parameterId);
        const otherRequired = bindings.some((entry) => entry.behaviorContractId !== kind && contracts.get(entry.behaviorContractId)?.parameterRequirements.some(callerRequired));
        for (const assignment of domainValues(domain.domain, requirement?.required === false)) emit(kind, { [parameter.parameterId]: assignment }, eligible && reasoning && domain.domain.kind === 'enum' && !!requirement && !otherRequired);
        if (domain.domain.kind !== 'enum') gap({ target, parameter }, 'Aligned min/mid/max integer samples are nonexhaustive; transition coverage unmapped');
      }
    }
  }
  function image(_target: ObligationTarget, operation: Pick<CompiledOperationContract, 'effectiveBehaviorBindings'>, emit: (kind: string, parameters: ObjectValue, mapped: boolean) => void, _gap: (target: unknown, reason: string) => void) {
    if (operation.effectiveBehaviorBindings.some((binding) => contracts.get(binding.behaviorContractId)?.capabilityId === 'input.image')) emit('image-recognition-with-text-negative-control', {}, false);
  }
  function semanticMetadata(kind: string) {
    const definition = contracts.get(kind);
    return { capabilityId: definition?.capabilityId ?? null, semanticOperationId: definition?.semanticOperationId ?? null };
  }
  function proofGroup(target: ObligationTarget, operation: Operation, group: CatalogueRuntime['compiled']['deploymentGroups'][number] | undefined) {
    if (!group) return undefined;
    const member = runtime.compiled.deployments.find((entry) => entry.operations.includes(operation));
    if (!member || target.dialect !== 'openai.chat-completions' || memberSlice(group, member).operationId !== operation.operationId) return undefined;
    try { return memberProofRoute(runtime, member.deploymentId, target.dialect, group.groupId); }
    catch { return undefined; }
  }
  function requestedBindings(operation: Operation, kind: string, parameters: ObjectValue) {
    try {
      const request = decodeChatSdkRequest(decodeRequest(parameterCellRequest(kind, 'proof-model', parameters)).request);
      return compiledRequestBehaviorBindings(request, operation, contracts);
    } catch { return []; }
  }
  function bindingAdmitsParameters(binding: Operation['effectiveBehaviorBindings'][number], parameters: ObjectValue): boolean {
    return Object.entries(parameters).every(([id, atom]) => {
      if (!isObjectValue(atom) || atom.state !== 'explicit') return false;
      return binding.parameterBindings.some((parameter) => {
        const domain = domains.get(parameter.parameterDomainId);
        return parameter.parameterId === id && domain?.parameterId === id && inParameterDomain(atom.value, domain.domain);
      });
    });
  }
  // A ceiling-only domain belongs to no member, so it is the public Group's
  // own limit: a receipt proves only values a public request can send. Group
  // aggregates and member-owned domains are meets and gate nothing here.
  function publicCeilingAdmits(binding: Operation['effectiveBehaviorBindings'][number], parameters: ObjectValue): boolean {
    return binding.parameterBindings.every((parameter) => {
      const domain = domains.get(parameter.parameterDomainId);
      if (domain?.bindingScope.kind !== 'ceiling-only') return true;
      const atom = parameters[parameter.parameterId];
      return !isObjectValue(atom) || inParameterDomain(atom.value, domain.domain);
    });
  }
  function capabilityAdmitted(requested: readonly Operation['effectiveBehaviorBindings'][number][], group: CatalogueRuntime['compiled']['deploymentGroups'][number], publicGroup: CatalogueRuntime['compiled']['deploymentGroups'][number], capability: string, parameters: ObjectValue, toolScenario: boolean): boolean {
    if (!group.capabilities.includes(capability)) return false;
    const bindings = requested.filter((binding) => contracts.get(binding.behaviorContractId)?.capabilityId === capability);
    const slice = singleWireOperation(group);
    const publicSlice = publicGroup.operations.find((entry) => entry.providerDialectId === slice.providerDialectId);
    return bindings.length > 0 && bindings.every((binding) => {
      const find = (entries: Operation['effectiveBehaviorBindings']) => entries.find((entry) => entry.behaviorContractId === binding.behaviorContractId);
      const ceiling = find(slice.effectiveBehaviorBindings);
      const publicCeiling = find(publicSlice?.effectiveBehaviorBindings ?? []);
      if (!ceiling || !publicCeiling) return false;
      if (toolScenario && capability === 'tools.function-roundtrip') return true;
      return [binding, ceiling].every((entry) => bindingAdmitsParameters(entry, parameters)) && publicCeilingAdmits(publicCeiling, parameters);
    });
  }
  function toolFidelity(target: ObligationTarget, operation: Operation, group: CatalogueRuntime['compiled']['deploymentGroups'][number], scenario: typeof toolControlScenarios[number]): CellFidelity[] {
    const decision = singleWireOperation(group).fidelityAdmission.degradationDecisions.find((entry) => entry.operationId === operation.operationId && entry.clientDialectId === target.dialect && entry.when.semanticFeatureId === scenario.feature && entry.when.canonicalPath === scenario.path && entry.semanticClass === 'operational' && entry.action === 'forward_unhonoured' && entry.resultContract.kind === 'reported-degradation' && entry.resultContract.reportCode === scenario.code);
    if (!decision || ![operation, singleWireOperation(group)].every((entry) => entry.reviewedDegradationApprovals?.some((approved) => canonical(approved) === canonical(decision))) || !group.projectionContract.fidelityCeiling.reportCarriers.some((entry) => entry.clientDialectId === target.dialect && entry.reportCarrierId === decision.reportCarrierId && entry.contractVersion === 'degradation-report.v1')) return [];
    return [{ fidelity: 'best_effort', expectedLoss: decision.resultContract.reportCode }];
  }
  function executableFidelities(target: ObligationTarget, operation: Operation, original: CatalogueRuntime['compiled']['deploymentGroups'][number] | undefined, kind: string, parameters: ObjectValue): CellFidelity[] {
    const scenario = toolControlScenarios.find((entry) => entry.kind === kind);
    const effort = kind === 'behavior.openai.chat-completions.reasoning.v1' && parameters['reasoning.effort'];
    const group = proofGroup(target, operation, original);
    if (!group) return [];
    const required = scenario ? ['tools.function-roundtrip', scenario.capability] : ['reasoning.control'];
    const requested = requestedBindings({ ...operation, effectiveBehaviorBindings: singleWireOperation(group).effectiveBehaviorBindings }, kind, parameters);
    if (!required.every((capability) => capabilityAdmitted(requested, group, original!, capability, parameters, !!scenario))) return [];
    const modes = singleWireOperation(group).fidelityAdmission.requestModes.filter((mode) => operation.fidelityAdmission.requestModes.includes(mode));
    if (effort) return modes.map((fidelity) => ({ fidelity }));
    if (!scenario || !modes.includes('best_effort') || canonical(parameters) !== canonical({ 'control.honoring': { state: 'explicit', value: 'LOSS_REQUIRED' } })) return [];
    return toolFidelity(target, operation, group, scenario);
  }
  return { contracts, domains, admission, enumerate, image, semanticMetadata, executableFidelities, cellBindings };
}
