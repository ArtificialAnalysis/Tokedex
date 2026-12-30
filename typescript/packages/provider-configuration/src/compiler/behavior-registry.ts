import type { AdapterManifest, BehaviorContractDefinition, BehaviorContractRegistrySnapshot, CompiledOperationContract } from '../schemas.js';
import { exactChatControlFeatures } from '../behavior-coverage.js';
import { indexUnique } from './lookups.js';
import { canonicalJson } from '../canonical-json.js';

const CLASSIFIED_CONTROL_OPERATIONS = ['chat.completions', 'responses'] as const;

const DEGRADABLE_SEMANTIC_FEATURES: Readonly<Record<string, {
  readonly canonicalPath: string;
  readonly semanticClass: 'advisory' | 'operational';
  readonly reportCode?: string;
  /** The operations that may forward the control unhonoured; Chat Completions unless named. */
  readonly forwardOperationIds?: readonly string[];
  // A control an upstream refuses or has no field for may also be left out, under its own report code.
  readonly omitReportCode?: string;
  /** The operations that may leave the control out; Chat Completions unless named. */
  readonly omitOperationIds?: readonly string[];
}>> = {
  // A required or named tool choice has no degradation: a caller who forces a
  // tool call cannot be served by a model that may answer in text instead.
  'operational.parallel-tool-calls-false': {
    canonicalPath: '$.parallelToolCalls', semanticClass: 'operational',
    reportCode: 'provider.degradation.tools.parallel_false_unhonoured', forwardOperationIds: CLASSIFIED_CONTROL_OPERATIONS,
  },
  'operational.json-object-format': {
    canonicalPath: '$.text.format.type', semanticClass: 'operational',
    reportCode: 'provider.degradation.output.json_object_unhonoured', forwardOperationIds: CLASSIFIED_CONTROL_OPERATIONS,
  },
  'operational.json-schema-format': {
    canonicalPath: '$.text.format.type', semanticClass: 'operational',
    reportCode: 'provider.degradation.output.json_schema_unhonoured', forwardOperationIds: CLASSIFIED_CONTROL_OPERATIONS,
  },
  'operational.json-schema-enforcement': {
    canonicalPath: '$.text.format.schema', semanticClass: 'operational',
    reportCode: 'provider.degradation.output.json_schema_unhonoured', forwardOperationIds: CLASSIFIED_CONTROL_OPERATIONS,
  },
  'operational.thinking-budget': {
    canonicalPath: '$.reasoning.budgetTokens', semanticClass: 'operational',
    reportCode: 'provider.degradation.reasoning.thinking_budget_unhonoured',
  },
  'operational.reasoning-effort': {
    canonicalPath: '$.reasoning.effort', semanticClass: 'operational',
    reportCode: 'provider.degradation.reasoning.effort_unhonoured',
  },
  'operational.stop-sequences': {
    canonicalPath: '$.stop', semanticClass: 'operational',
    reportCode: 'provider.degradation.output.stop_sequences_unhonoured',
    omitReportCode: 'provider.degradation.output.stop_sequences_omitted',
  },
  'operational.seed': {
    canonicalPath: '$.seed', semanticClass: 'operational',
    omitReportCode: 'provider.degradation.request.seed_omitted', omitOperationIds: ['chat.completions', 'responses'],
  },
  'advisory.provider-hint': {
    canonicalPath: '$.request.advisoryHint',
    semanticClass: 'advisory',
  },
  'operational.provider-preference': {
    canonicalPath: '$.request.providerPreference',
    semanticClass: 'operational',
  },
  'advisory.public-dialect-beta': {
    canonicalPath: '$.publicDialect.anthropicBeta',
    semanticClass: 'advisory',
  },
  'advisory.prompt-cache-breakpoint': {
    canonicalPath: '$.promptCacheBreakpoint',
    semanticClass: 'advisory',
  },
  'advisory.tool-deferral': {
    canonicalPath: '$.publicDialect.anthropicToolDeferral',
    semanticClass: 'advisory',
  },
  'advisory.request-metadata': {
    canonicalPath: '$.metadata',
    semanticClass: 'advisory',
  },
  'advisory.reasoning-control': {
    canonicalPath: '$.reasoning.mode',
    semanticClass: 'advisory',
  },
  'operational.context-management-edit': {
    canonicalPath: '$.contextManagement',
    semanticClass: 'operational',
  },
  'operational.instruction-placement': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'advisory.reasoning-effort': {
    canonicalPath: '$.reasoning.effort',
    semanticClass: 'advisory',
  },
  'advisory.reasoning-budget': {
    canonicalPath: '$.reasoning.budgetTokens',
    semanticClass: 'advisory',
  },
  'operational.encrypted-reasoning-request': {
    canonicalPath: '$.include',
    semanticClass: 'operational',
  },
  'advisory.prompt-cache-hint': {
    canonicalPath: '$.promptCache',
    semanticClass: 'advisory',
  },
  'advisory.reasoning-summary': {
    canonicalPath: '$.reasoning.summary',
    semanticClass: 'advisory',
  },
  'operational.foreign-reasoning-replay': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'operational.replayed-tool-signature': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'operational.tool-namespace': {
    canonicalPath: '$.tools',
    semanticClass: 'operational',
  },
  'operational.hosted-tool-access': {
    canonicalPath: '$.tools',
    semanticClass: 'operational',
  },
  'operational.custom-tool': {
    canonicalPath: '$.tools',
    semanticClass: 'operational',
  },
  'advisory.reasoning-display': {
    canonicalPath: '$.reasoning.display',
    semanticClass: 'advisory',
  },
  'operational.reasoning-signature': {
    canonicalPath: '$.reasoning',
    semanticClass: 'operational',
  },
  'operational.document-citations': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'operational.image-detail': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'operational.message-name': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'operational.strict-tool-schema': {
    canonicalPath: '$.strictTools',
    semanticClass: 'operational',
  },
  'operational.unknown-field': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
  'operational.conversation-detail': {
    canonicalPath: '$.input',
    semanticClass: 'operational',
  },
};

function canonicalPathSegments(path: string): readonly string[] {
  if (!path.startsWith('$.')) throw new Error(`Degradation path must begin with $.: ${path}`);
  const segments = path.slice(2).split('.');
  if (segments.some((segment) => !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment))) {
    throw new Error(`Degradation path is not a closed dotted path: ${path}`);
  }
  return segments;
}

export function assertDegradationRuleValid(
  rule: AdapterManifest['operations'][number]['degradationRules'][number],
  operationId: string,
): void {
  if (rule.operationId !== operationId) {
    throw new Error(`Degradation ${rule.degradationId} operation does not match its operation contract`);
  }
  canonicalPathSegments(rule.when.canonicalPath);
  const authority = DEGRADABLE_SEMANTIC_FEATURES[rule.when.semanticFeatureId];
  if (authority === undefined || authority.canonicalPath !== rule.when.canonicalPath) {
    throw new Error(`Degradation ${rule.degradationId} does not match closed semantic feature authority`);
  }
  if (rule.semanticClass !== authority.semanticClass) {
    throw new Error(`Degradation ${rule.degradationId} semantic class conflicts with its feature authority`);
  }
  const omitted = authority.omitReportCode !== undefined && rule.action === 'omit'
    && (authority.omitOperationIds ?? ['chat.completions']).includes(rule.operationId) && rule.resultContract.reportCode === authority.omitReportCode;
  const forwarded = authority.reportCode !== undefined && rule.action === 'forward_unhonoured'
    && (authority.forwardOperationIds ?? ['chat.completions']).includes(rule.operationId) && rule.resultContract.reportCode === authority.reportCode;
  // A feature with a closed report code admits only its closed rules.
  if (!omitted && !forwarded && (authority.reportCode !== undefined || authority.omitReportCode !== undefined || rule.action === 'forward_unhonoured')) {
    throw new Error(`Degradation ${rule.degradationId} exceeds closed unchanged-forward authority`);
  }
}

export interface BehaviorRegistryIndex {
  readonly contracts: ReadonlyMap<string, BehaviorContractDefinition>;
  readonly domains: ReadonlyMap<string, BehaviorContractRegistrySnapshot['parameterDomains'][number]>;
}

export function exactControlFeatures(bindings: CompiledOperationContract['effectiveBehaviorBindings'], registry: BehaviorRegistryIndex): ReadonlySet<string> {
  return exactChatControlFeatures(bindings, {
    getBehaviorContract: (id) => registry.contracts.get(id),
    getParameterDomain: (id) => registry.domains.get(id),
  });
}

export function validateBehaviorRegistry(
  registry: Pick<BehaviorContractRegistrySnapshot, 'behaviorContracts' | 'parameterDomains'>,
): BehaviorRegistryIndex {
  const contracts = indexUnique(registry.behaviorContracts, (entry) => entry.behaviorContractId, 'behavior contract');
  const domains = indexUnique(registry.parameterDomains, (entry) => entry.parameterDomainId, 'parameter domain');
  for (const domain of registry.parameterDomains) {
    if (domain.domain.kind === 'enum') {
      indexUnique(
        domain.domain.values,
        (value) => `${typeof value}:${canonicalJson(value)}`,
        `value in parameter domain ${domain.parameterDomainId}`,
      );
    } else {
      if (domain.domain.minimum > domain.domain.maximum) {
        throw new Error(`Parameter domain ${domain.parameterDomainId} has an inverted integer range`);
      }
      if ((domain.domain.maximum - domain.domain.minimum) % domain.domain.step !== 0) {
        throw new Error(`Parameter domain ${domain.parameterDomainId} maximum is not aligned to its step`);
      }
    }
  }
  for (const contract of registry.behaviorContracts) {
    indexUnique(
      contract.parameterRequirements,
      (requirement) => requirement.parameterId,
      `parameter requirement in ${contract.behaviorContractId}`,
    );
    indexUnique(
      contract.requiredBehaviorContractIds,
      (value) => value,
      `required behavior contract in ${contract.behaviorContractId}`,
    );
    for (const requiredId of contract.requiredBehaviorContractIds) {
      const required = contracts.get(requiredId);
      if (required === undefined) {
        throw new Error(`Behavior contract ${contract.behaviorContractId} has unknown dependency ${requiredId}`);
      }
      if (required.semanticOperationId !== contract.semanticOperationId) {
        throw new Error(`Behavior contract ${contract.behaviorContractId} has a cross-operation dependency`);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (contractId: string): void => {
    if (visiting.has(contractId)) throw new Error(`Behavior contract dependency cycle at ${contractId}`);
    if (visited.has(contractId)) return;
    visiting.add(contractId);
    const contract = contracts.get(contractId);
    if (contract === undefined) throw new Error(`Unknown behavior contract ${contractId}`);
    for (const requiredId of contract.requiredBehaviorContractIds) visit(requiredId);
    visiting.delete(contractId);
    visited.add(contractId);
  };
  for (const contractId of contracts.keys()) visit(contractId);
  return { contracts, domains };
}
