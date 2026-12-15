import { FidelityError, type CanonicalResponseRequest, type ToolDefinition } from '@tokedex/core/ir';
import { IMAGE_GENERATION_REPLAY_ISSUE, IMAGE_GENERATION_REPLAY_REFUSAL } from '@tokedex/codecs/responses';

type ToolControl = 'declaration' | 'input' | 'choice';
type CrossDialectRule = 'refuse' | {
  readonly semanticFeatureId: 'operational.tool-namespace' | 'operational.custom-tool' | 'operational.hosted-tool-access';
};

type ToolFamilyReplay =
  | { readonly replay: 'provider-state'; readonly replayRefusal: { readonly code: string; readonly message: string } }
  | { readonly replay: 'stateless' | 'unprobed'; readonly replayRefusal?: never };

interface ToolFamilyFacts {
  readonly id: string;
  readonly declarationTypes: readonly string[];
  readonly callItemTypes: readonly string[];
  readonly outputItemTypes: readonly string[];
  readonly toolChoiceTargets: readonly string[];
  readonly executor: 'provider' | 'client';
  /** The catalogue capability a Group binds to admit this family; absent while no Endpoint can bind it. */
  readonly capabilityId?: `tools.${string}`;
  readonly crossDialect: CrossDialectRule;
  readonly admission: 'roundtrip' | 'native-responses' | 'unadmitted';
  readonly nativeControls: readonly ToolControl[];
  readonly bindingControls: readonly ToolControl[];
  readonly pairsClientCalls: boolean;
}

export type ToolFamily = ToolFamilyFacts & ToolFamilyReplay;

type FamilyDefinition = Pick<ToolFamily, 'id' | 'declarationTypes' | 'callItemTypes' | 'outputItemTypes' | 'toolChoiceTargets' | 'executor'>
  & Partial<Omit<ToolFamily, 'replay' | 'replayRefusal'>>
  & ToolFamilyReplay;

function family(value: FamilyDefinition): ToolFamily {
  return Object.freeze({
    crossDialect: 'refuse', admission: 'unadmitted', pairsClientCalls: false,
    ...value,
    declarationTypes: Object.freeze([...value.declarationTypes]),
    callItemTypes: Object.freeze([...value.callItemTypes]),
    outputItemTypes: Object.freeze([...value.outputItemTypes]),
    toolChoiceTargets: Object.freeze([...value.toolChoiceTargets]),
    nativeControls: Object.freeze([...(value.nativeControls ?? [])]),
    bindingControls: Object.freeze([...(value.bindingControls ?? [])]),
  });
}

export const TOOL_FAMILIES: readonly ToolFamily[] = Object.freeze([
  family({ id: 'function', declarationTypes: ['function'], callItemTypes: ['function_call'], outputItemTypes: ['function_call_output'], toolChoiceTargets: ['function'],
    executor: 'client', replay: 'stateless', capabilityId: 'tools.function-roundtrip', admission: 'roundtrip', pairsClientCalls: true }),
  family({ id: 'custom', declarationTypes: ['custom'], callItemTypes: ['custom_tool_call'], outputItemTypes: ['custom_tool_call_output'], toolChoiceTargets: ['custom'],
    executor: 'client', replay: 'stateless', capabilityId: 'tools.custom-roundtrip', admission: 'roundtrip', pairsClientCalls: true,
    crossDialect: { semanticFeatureId: 'operational.custom-tool' } }),
  family({ id: 'namespace', declarationTypes: ['namespace'], callItemTypes: [], outputItemTypes: [], toolChoiceTargets: ['namespace'],
    executor: 'client', replay: 'stateless', capabilityId: 'tools.namespace', admission: 'native-responses',
    nativeControls: ['declaration'], bindingControls: ['declaration'],
    crossDialect: { semanticFeatureId: 'operational.tool-namespace' } }),
  family({ id: 'code_interpreter', declarationTypes: ['code_interpreter'], callItemTypes: ['code_interpreter_call'], outputItemTypes: [], toolChoiceTargets: ['code_interpreter'],
    executor: 'provider', replay: 'stateless', capabilityId: 'tools.code-interpreter', admission: 'native-responses',
    nativeControls: ['declaration', 'input', 'choice'], bindingControls: ['declaration', 'input', 'choice'] }),
  family({ id: 'image_generation', declarationTypes: ['image_generation'], callItemTypes: ['image_generation_call'], outputItemTypes: [], toolChoiceTargets: ['image_generation'],
    executor: 'provider', replay: 'provider-state', capabilityId: 'tools.image-generation', admission: 'native-responses',
    nativeControls: ['declaration', 'choice'], bindingControls: ['declaration', 'choice'],
    replayRefusal: { code: IMAGE_GENERATION_REPLAY_ISSUE, message: IMAGE_GENERATION_REPLAY_REFUSAL } }),
  family({ id: 'web_search', declarationTypes: ['web_search', 'web_search_preview'], callItemTypes: ['web_search_call'], outputItemTypes: [], toolChoiceTargets: ['web_search', 'web_search_preview'],
    executor: 'provider', replay: 'stateless', capabilityId: 'tools.web-search', admission: 'native-responses',
    nativeControls: ['declaration', 'input', 'choice'], bindingControls: ['declaration', 'input', 'choice'],
    crossDialect: { semanticFeatureId: 'operational.hosted-tool-access' } }),
  family({ id: 'file_search', declarationTypes: ['file_search'], callItemTypes: ['file_search_call'], outputItemTypes: [], toolChoiceTargets: ['file_search'],
    executor: 'provider', replay: 'unprobed' }),
  family({ id: 'computer', declarationTypes: ['computer', 'computer_use_preview'], callItemTypes: ['computer_call'], outputItemTypes: ['computer_call_output'], toolChoiceTargets: ['computer', 'computer_use_preview'],
    executor: 'client', replay: 'unprobed', pairsClientCalls: true }),
  family({ id: 'mcp', declarationTypes: ['mcp'], callItemTypes: ['mcp_call', 'mcp_list_tools', 'mcp_approval_request'], outputItemTypes: ['mcp_approval_response'], toolChoiceTargets: ['mcp'],
    executor: 'provider', replay: 'unprobed' }),
  family({ id: 'local_shell', declarationTypes: ['local_shell'], callItemTypes: ['local_shell_call'], outputItemTypes: ['local_shell_call_output'], toolChoiceTargets: ['local_shell'],
    executor: 'client', replay: 'unprobed', pairsClientCalls: true }),
  family({ id: 'shell', declarationTypes: ['function_shell'], callItemTypes: ['shell_call'], outputItemTypes: ['shell_call_output'], toolChoiceTargets: ['function_shell'],
    executor: 'client', replay: 'unprobed', pairsClientCalls: true }),
  family({ id: 'apply_patch', declarationTypes: ['apply_patch'], callItemTypes: ['apply_patch_call'], outputItemTypes: ['apply_patch_call_output'], toolChoiceTargets: ['apply_patch'],
    executor: 'client', replay: 'unprobed', pairsClientCalls: true }),
  // The provider names no tool_choice form that selects tool search, so the family has no choice target.
  family({ id: 'tool_search', declarationTypes: ['tool_search'], callItemTypes: ['tool_search_call'], outputItemTypes: ['tool_search_output'], toolChoiceTargets: [],
    executor: 'client', replay: 'stateless', capabilityId: 'tools.tool-search', admission: 'native-responses', pairsClientCalls: true,
    nativeControls: ['declaration', 'input'], bindingControls: ['declaration', 'input'] }),
  family({ id: 'program', declarationTypes: ['programmatic'], callItemTypes: ['program'], outputItemTypes: ['program_output'], toolChoiceTargets: ['programmatic'],
    executor: 'client', replay: 'unprobed', pairsClientCalls: true }),
  family({ id: 'deferred', declarationTypes: ['deferred'], callItemTypes: [], outputItemTypes: [], toolChoiceTargets: ['deferred'],
    executor: 'client', replay: 'unprobed' }),
]);

function index(types: (family: ToolFamily) => readonly string[]): ReadonlyMap<string, ToolFamily> {
  return new Map(TOOL_FAMILIES.flatMap((family) => types(family).map((type) => [type, family] as const)));
}

const declarations = index((family) => family.declarationTypes);
const items = index((family) => [...family.callItemTypes, ...family.outputItemTypes]);
const choices = index((family) => family.toolChoiceTargets);

export function declaredToolFamily(type: string): ToolFamily | undefined { return declarations.get(type); }
export function inputToolFamily(type: string): ToolFamily | undefined { return items.get(type); }
export function chosenToolFamily(type: string): ToolFamily | undefined { return choices.get(type); }

export function admitsToolControl(family: ToolFamily | undefined, control: ToolControl, nativeResponses: boolean): boolean {
  if (family === undefined) return false;
  if (control === 'input' && family.replay !== 'stateless') return false;
  if (family.admission === 'roundtrip') return true;
  return nativeResponses && family.admission === 'native-responses' && family.nativeControls.includes(control);
}

export function requestedRegistryCapability(request: CanonicalResponseRequest, capabilityId: string): boolean {
  return TOOL_FAMILIES.filter((family) => family.capabilityId === capabilityId).some((family) => {
    if (family.bindingControls.includes('declaration') && toolDeclarations(request).some(({ tool }) => family.declarationTypes.includes(tool.type))) return true;
    if (family.bindingControls.includes('input') && Array.isArray(request.input)
      && request.input.some((item) => nativeInputTypes(item).some((type) => family.callItemTypes.includes(type) || family.outputItemTypes.includes(type)))) return true;
    const choice = request.toolChoice;
    if (!family.bindingControls.includes('choice') || choice === undefined || choice === null || typeof choice === 'string') return false;
    return (choice.type === 'allowed_tools' ? choice.tools : [choice]).some((target) => family.toolChoiceTargets.includes(target.type));
  });
}

/** A declared tool and its caller path; `index` is set for an entry of the top-level tools list. */
export interface ToolDeclaration {
  readonly tool: ToolDefinition;
  readonly path: string;
  readonly index?: number;
}

function membersOf({ tool, path }: ToolDeclaration): ToolDeclaration[] {
  if (tool.type !== 'namespace' && tool.type !== 'tool_search' && tool.type !== 'deferred') return [];
  // The Responses decoder normalizes both tools and config.tools into config.
  const members = tool.config['tools'];
  if (!Array.isArray(members)) return [];
  return members.flatMap((member, index) => (
    member !== null && typeof member === 'object' && !Array.isArray(member) && typeof (member as { type?: unknown }).type === 'string'
      ? [{ tool: member as unknown as ToolDefinition, path: `${path}.tools[${index}]` }]
      : []
  ));
}

/**
 * Every tool the request declares: its tools list, the tool lists that
 * additional_tools and tool_search_output items carry, and the members of a
 * namespace in any of those. A namespace binding admits only the wrapper, so
 * each member is admitted like a top-level tool of its type.
 */
export function toolDeclarations(request: CanonicalResponseRequest): readonly ToolDeclaration[] {
  const listed: ToolDeclaration[] = (request.tools ?? []).map((tool, index) => ({ tool, path: `tools[${index}]`, index }));
  if (Array.isArray(request.input)) {
    request.input.forEach((item, itemIndex) => {
      if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return;
      item.tools.forEach((tool: ToolDefinition, index: number) => listed.push({ tool, path: `$.input[${itemIndex}].tools[${index}]` }));
    });
  }
  return listed.flatMap((declaration) => declaration.tool.type === 'namespace'
    ? [declaration, ...membersOf(declaration)] : [declaration]);
}

/** A tool lookup binding does not authorize hosted search inside its config.
 * A tool_search_output item's own tools are regular declarations, checked above. */
export function nestedLookupSearch(request: CanonicalResponseRequest): ToolDeclaration | undefined {
  const pending = toolDeclarations(request).filter(({ tool }) => tool.type === 'tool_search' || tool.type === 'deferred');
  for (const parent of pending) {
    for (const member of membersOf(parent)) {
      if (declaredToolFamily(member.tool.type)?.capabilityId === 'tools.web-search') return member;
      pending.push(member);
    }
  }
  return undefined;
}

const NESTABLE_TOOL_TYPES: ReadonlySet<string> = new Set(['function', 'custom']);

/** The caller path and type of the first tool nested in a namespace that only a top-level list can declare. */
export function unnestableTool(request: CanonicalResponseRequest): { readonly path: string; readonly type: string } | undefined {
  for (const { tool, path } of toolDeclarations(request)) {
    if (tool.type !== 'namespace') continue;
    const nested = tool.config['tools'];
    if (!Array.isArray(nested)) continue;
    for (const [index, entry] of nested.entries()) {
      const type = entry !== null && typeof entry === 'object' && !Array.isArray(entry) ? (entry as { type?: unknown }).type : undefined;
      if (typeof type !== 'string' || !NESTABLE_TOOL_TYPES.has(type)) return { path: `${path}.tools[${index}]`, type: String(type) };
    }
  }
  return undefined;
}

/**
 * The item types an input item stands for. An opaque Responses item is sent
 * upstream as its data, so it counts as both its nativeType and its data's type.
 */
export function nativeInputTypes(item: unknown): readonly string[] {
  if (item === null || typeof item !== 'object' || !('type' in item) || typeof item.type !== 'string') return [];
  if (item.type !== 'opaque' || !('dialect' in item) || item.dialect !== 'openai.responses') return [item.type];
  const nativeType = 'nativeType' in item ? item.nativeType : undefined;
  const data = 'data' in item ? item.data : undefined;
  const dataType = data !== null && typeof data === 'object' && 'type' in data ? data.type : undefined;
  return [...new Set([nativeType, dataType].filter((type): type is string => typeof type === 'string'))];
}

export function assertToolFamilyReplay(input: unknown, path = '$.input'): void {
  if (!Array.isArray(input)) return;
  for (const [index, item] of (input as readonly unknown[]).entries()) {
    const family = nativeInputTypes(item).map(inputToolFamily).find((entry) => entry?.replay === 'provider-state');
    if (family?.replay !== 'provider-state') continue;
    throw new FidelityError([{
      path: `${path}[${index}]`,
      code: family.replayRefusal.code,
      feature: family.replayRefusal.message,
      fidelity: 'unsupported',
    }], 'request');
  }
}
