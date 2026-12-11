import type { BehaviorContractDefinition, CompiledDeployment, ParameterDomainDefinition } from './schemas.js';

const CLASSIFIED_CONTROLS = [
  ['tools.named-function-choice', 'tools.named-function-choice', 'tools'],
  ['tools.required-choice', 'tools.required-choice', 'tools'],
  ['tools.parallel-calls-disabled', 'tools.parallel-calls-disabled', 'tools'],
  ['output.json-object', 'output.json-object', 'structured-output'],
  ['output.json-schema', 'output.json-schema', 'structured-output'],
] as const;

function classifiedControls<const Prefix extends string, const Operation extends string>(prefix: Prefix, semanticOperationId: Operation) {
  return Object.freeze(CLASSIFIED_CONTROLS.map(([suffix, capabilityId, area]) => Object.freeze({
    behaviorContractId: `${prefix}.${suffix}` as `${Prefix}.${typeof suffix}`, capabilityId, area,
    semanticOperationId, phase: 'request' as const,
    parameterRequirements: Object.freeze([Object.freeze({ parameterId: 'control.honoring', required: true })]),
    requiredBehaviorContractIds: Object.freeze([]),
  })));
}

/** Generic control semantics, not provider capability declarations or request triggers. */
export const CLASSIFIED_CHAT_CONTROLS = classifiedControls('chat', 'chat.completions');

/** The same controls on Responses: a Chat or Messages caller's controls, honoured on a Responses route. */
export const CLASSIFIED_RESPONSES_CONTROLS = classifiedControls('responses', 'responses');

const CLASSIFIED_OPERATION_CONTROLS = [...CLASSIFIED_CHAT_CONTROLS, ...CLASSIFIED_RESPONSES_CONTROLS];

/** Only a Responses route binding a classified control holds callers' controls to their bindings. */
export function bindsClassifiedResponsesControl(bindings: readonly { readonly behaviorContractId: string }[]): boolean {
  return bindings.some((binding) => CLASSIFIED_RESPONSES_CONTROLS.some((control) => control.behaviorContractId === binding.behaviorContractId));
}

type ControlBindings = CompiledDeployment['operations'][number]['effectiveBehaviorBindings'];

/** The request feature a classified Chat control honours, keyed by its capability. */
export const CHAT_CONTROL_SEMANTIC_FEATURES: Readonly<Record<string, string>> = Object.freeze({
  'tools.named-function-choice': 'operational.named-tool-choice',
  'tools.required-choice': 'operational.required-tool-choice',
  'tools.parallel-calls-disabled': 'operational.parallel-tool-calls-false',
  'output.json-object': 'operational.json-object-format',
  'output.json-schema': 'operational.json-schema-format',
});

/**
 * The request features a Group promises to honour exactly: a classified Chat
 * control bound to the EXACT domain alone. A member that can honour such a
 * control only lossily is excluded for that control, so its loss decision
 * never reaches the Group.
 */
export function exactChatControlFeatures(bindings: readonly ControlBindings[number][], authority: ClassifiedControlLookups): ReadonlySet<string> {
  const features = new Set<string>();
  for (const binding of bindings) {
    const feature = CHAT_CONTROL_SEMANTIC_FEATURES[authority.getBehaviorContract(binding.behaviorContractId)?.capabilityId ?? ''];
    const domain = binding.parameterBindings.length === 1 ? authority.getParameterDomain(binding.parameterBindings[0]!.parameterDomainId)?.domain : undefined;
    if (feature !== undefined && domain?.kind === 'enum' && domain.values.length === 1 && domain.values[0] === 'EXACT') features.add(feature);
  }
  return features;
}
export interface ClassifiedControlLookups {
  getBehaviorContract(id: string): BehaviorContractDefinition | undefined;
  getParameterDomain(id: string): ParameterDomainDefinition | undefined;
}

/** Absence is unknown. Only a selected, well-formed witness supplies a class. */
export function assertClassifiedChatControlBindings(
  bindings: readonly ControlBindings[number][],
  authority: ClassifiedControlLookups,
  context: 'serving-singleton' | 'ceiling/group-union',
  operationId: string,
): void {
  const definitions = bindings.map((binding) => authority.getBehaviorContract(binding.behaviorContractId));
  const relevant = bindings.some((binding, index) => CLASSIFIED_OPERATION_CONTROLS.some((control) =>
    control.behaviorContractId === binding.behaviorContractId || control.capabilityId === definitions[index]?.capabilityId)
    || binding.parameterBindings.some((parameter) => parameter.parameterId === 'control.honoring')
    || definitions[index]?.parameterRequirements.some((parameter) => parameter.parameterId === 'control.honoring'));
  if (!relevant) return;
  const fail = (): never => { throw new Error('Invalid classified Chat control witness'); };
  if (new Set(bindings.map((binding) => binding.behaviorContractId)).size !== bindings.length) fail();
  for (const [index, binding] of bindings.entries()) {
    const definition = definitions[index];
    const control = CLASSIFIED_OPERATION_CONTROLS.find((candidate) => candidate.behaviorContractId === binding.behaviorContractId);
    const classified = control !== undefined || CLASSIFIED_OPERATION_CONTROLS.some((candidate) => candidate.capabilityId === definition?.capabilityId)
      || binding.parameterBindings.some((parameter) => parameter.parameterId === 'control.honoring')
      || definition?.parameterRequirements.some((parameter) => parameter.parameterId === 'control.honoring');
    if (!classified) continue;
    if (control === undefined || definition === undefined) fail();
    if (definition!.behaviorContractId !== control!.behaviorContractId || definition!.capabilityId !== control!.capabilityId
      || operationId !== control!.semanticOperationId || definition!.semanticOperationId !== control!.semanticOperationId
      || definition!.phase !== control!.phase || definition!.area !== control!.area
      || definition!.requiredBehaviorContractIds.length !== 0 || definition!.parameterRequirements.length !== 1
      || definition!.parameterRequirements[0]!.parameterId !== 'control.honoring' || definition!.parameterRequirements[0]!.required !== true) fail();
    if (binding.parameterBindings.length !== 1 || binding.parameterBindings[0]!.parameterId !== 'control.honoring') fail();
    const parameter = binding.parameterBindings[0]!;
    const domain = authority.getParameterDomain(parameter.parameterDomainId);
    if (domain === undefined || domain.parameterDomainId !== parameter.parameterDomainId || domain.parameterId !== 'control.honoring' || domain.domain.kind !== 'enum') fail();
    const values = domain!.domain.kind === 'enum' ? domain!.domain.values : [];
    if (values.length === 0 || values.length > 2 || new Set(values).size !== values.length
      || values.some((value) => value !== 'EXACT' && value !== 'LOSS_REQUIRED')
      || (context === 'serving-singleton' && values.length !== 1)) fail();
  }
}

type Domain = ParameterDomainDefinition['domain'];

export function inParameterDomain(value: unknown, domain: Domain): boolean {
  if (domain.kind === 'enum') return domain.values.some((candidate) => Object.is(candidate, value));
  return typeof value === 'number' && Number.isInteger(value)
    && value >= domain.minimum && value <= domain.maximum
    && (value - domain.minimum) % domain.step === 0;
}

const RESPONSES_REASONING_SUMMARY = 'behavior.openai.responses.reasoning-summary.v1';

/** Whether an operation's own Responses summary binding admits a Group's default reasoning summary. */
export function admitsDefaultReasoningSummary(
  bindings: readonly { readonly behaviorContractId: string; readonly parameterBindings: readonly { readonly parameterId: string; readonly parameterDomainId: string }[] }[],
  summary: string,
  domainOf: (parameterDomainId: string) => Domain | undefined,
): boolean {
  return bindings.some((binding) => binding.behaviorContractId === RESPONSES_REASONING_SUMMARY && binding.parameterBindings.some((parameter) => {
    const domain = domainOf(parameter.parameterDomainId);
    return parameter.parameterId === 'reasoning.summary' && domain !== undefined && inParameterDomain(summary, domain);
  }));
}

export function isParameterDomainSubset(narrower: Domain, broader: Domain): boolean {
  if (narrower.kind !== broader.kind) return false;
  // Compiler enum authority has always treated signed zero as the same JSON value.
  if (narrower.kind === 'enum' && broader.kind === 'enum') return narrower.values.every((value) => broader.values.some((candidate) => candidate === value));
  if (narrower.kind !== 'integer-range' || broader.kind !== 'integer-range') return false;
  return narrower.minimum >= broader.minimum && narrower.maximum <= broader.maximum
    && (narrower.minimum - broader.minimum) % broader.step === 0
    && narrower.step % broader.step === 0;
}

type Progression = { first: bigint; last: bigint; step: bigint };
const mod = (a: bigint, b: bigint): bigint => ((a % b) + b) % b;

function intersect(a: Progression, b: Progression): Progression | undefined {
  // Extended Euclid supplies both gcd and the modular inverse for CRT.
  let [g, r, x, nextX] = [a.step, b.step, 1n, 0n];
  while (r !== 0n) {
    const q = g / r;
    [g, r, x, nextX] = [r, g - q * r, nextX, x - q * nextX];
  }
  const delta = b.first - a.first;
  if (delta % g !== 0n) return undefined;
  const step = a.step * (b.step / g);
  const residue = mod(a.first + a.step * mod(delta / g * x, b.step / g), step);
  const low = a.first > b.first ? a.first : b.first;
  const last = a.last < b.last ? a.last : b.last;
  const first = low + mod(residue - low, step);
  return first > last ? undefined : { first, last: last - mod(last - first, step), step };
}

const count = (p: Progression): bigint => (p.last - p.first) / p.step + 1n;
const COVERAGE_WORK_LIMIT = 100_000;

/** Exact union coverage, without enumerating integer values or widening gaps. */
export function isParameterDomainCovered(target: Domain, members: readonly Domain[]): boolean {
  let work = 0;
  const spend = (): void => {
    if (++work > COVERAGE_WORK_LIMIT) {
      throw new Error(`Parameter domain configuration complexity exceeds ${COVERAGE_WORK_LIMIT} coverage work units; simplify or split the member domains (merge same-lattice ranges and reduce differing steps/offsets).`);
    }
  };
  // Bound normalization as well as exact counting, before any member scans.
  for (let i = 0; i < members.length; i++) spend();
  if (members.length === 0 || members.some((member) => member.kind !== target.kind)) return false;
  if (members.some((member) => isParameterDomainSubset(target, member))) return true;
  if (target.kind === 'enum') return target.values.every((value) => members.some((member) => isParameterDomainSubset({ kind: 'enum', values: [value] }, member)));
  const progression = (domain: Extract<Domain, { kind: 'integer-range' }>): Progression => ({
    first: BigInt(domain.minimum),
    last: BigInt(domain.maximum) - mod(BigInt(domain.maximum) - BigInt(domain.minimum), BigInt(domain.step)),
    step: BigInt(domain.step),
  });
  const whole = progression(target);
  const lattices = new Map<string, Progression[]>();
  for (const member of members) {
    if (member.kind !== 'integer-range') return false;
    spend();
    const piece = intersect(whole, progression(member));
    if (piece === undefined) continue;
    const key = `${piece.step}:${mod(piece.first, piece.step)}`;
    const lattice = lattices.get(key);
    if (lattice) lattice.push(piece);
    else lattices.set(key, [piece]);
  }
  const pieces: Progression[] = [];
  for (const lattice of lattices.values()) {
    lattice.sort((a, b) => {
      spend();
      return a.first < b.first ? -1 : a.first > b.first ? 1 : 0;
    });
    let merged: Progression | undefined;
    for (const piece of lattice) {
      spend();
      if (merged && piece.first <= merged.last + merged.step) {
        if (piece.last > merged.last) merged.last = piece.last;
      } else {
        merged = { ...piece };
        pieces.push(merged);
      }
    }
  }
  // Iterative inclusion-exclusion combines identical intersections, avoiding
  // recursive subset expansion and unbounded call-stack depth. Never return a
  // partial result when the deterministic work budget is exhausted.
  const terms = new Map<string, { progression: Progression; coefficient: bigint }>();
  const keyOf = (p: Progression): string => `${p.first}:${p.last}:${p.step}`;
  for (const piece of pieces) {
    const changes = new Map<string, { progression: Progression; coefficient: bigint }>();
    changes.set(keyOf(piece), { progression: piece, coefficient: 1n });
    for (const term of terms.values()) {
      spend();
      const overlap = intersect(term.progression, piece);
      if (!overlap) continue;
      const key = keyOf(overlap);
      const previous = changes.get(key);
      changes.set(key, { progression: overlap, coefficient: (previous?.coefficient ?? 0n) - term.coefficient });
    }
    for (const [key, change] of changes) {
      spend();
      const coefficient = (terms.get(key)?.coefficient ?? 0n) + change.coefficient;
      if (coefficient === 0n) terms.delete(key);
      else terms.set(key, { progression: change.progression, coefficient });
    }
  }
  let total = 0n;
  for (const term of terms.values()) {
    spend();
    total += term.coefficient * count(term.progression);
  }
  return total === count(whole);
}
