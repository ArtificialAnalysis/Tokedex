import { FidelityError } from './errors.js';
import type {
  Fidelity,
  FidelityIssue,
  FidelityReport,
  FidelityPolicy,
  FidelityDegradation,
  FidelityDecision,
} from './fidelity-types.js';
import type { ProviderConstraintPredicate, ProviderProfile, ProviderRequestFeature } from './provider-contract.js';
import type { FunctionTool } from './tools.js';
import type { CanonicalResponseRequest } from './request.js';

/** A function tool whose input schema is checked against a provider profile. */
export interface FunctionInputSchemaTarget {
  /** The function tool whose input schema is analyzed. */
  readonly tool: FunctionTool;
  /** Canonical source path to the function input schema. */
  readonly path: string;
  /** Other canonical paths that a degradation approved for this schema also covers. */
  readonly relatedPaths?: readonly string[];
}

const RANK: Readonly<Record<Fidelity, number>> = {
  native: 0,
  lossless_transform: 1,
  lossy_transform: 2,
  unsupported: 3,
};

/** Builds a report from issues; its fidelity is the worst issue, or lossy when degradations were applied. */
export function fidelityReport(
  issues: readonly FidelityIssue[] = [],
  policy: FidelityPolicy = 'strict',
  degradations: readonly FidelityDegradation[] = [],
): FidelityReport {
  let fidelity: Fidelity = 'native';
  for (const issue of issues) {
    if (RANK[issue.fidelity] > RANK[fidelity]) fidelity = issue.fidelity;
  }
  if (degradations.length > 0 && fidelity !== 'unsupported') fidelity = 'lossy_transform';
  return { policy, fidelity, issues, degradations };
}

/** Combines reports into one; the result is best-effort if any input is, and keeps all issues and degradations. */
export function mergeFidelityReports(...reports: readonly FidelityReport[]): FidelityReport {
  const policy = reports.some((report) => report.policy === 'best_effort') ? 'best_effort' : 'strict';
  return fidelityReport(
    reports.flatMap((report) => report.issues),
    policy,
    reports.flatMap((report) => report.degradations),
  );
}

const FORBIDDEN_DEGRADATION_SEGMENTS = new Set([
  'id', 'itemId', 'callId', 'assistantMessageId', 'providerState', 'encryptedContent',
  'arguments', 'output', 'toolChoice', 'tools', 'name', 'reasoning', 'summary',
  'refusal', 'annotation', 'annotations', 'phase', 'hosted', 'continuation', 'stream',
  'usage', 'secrets', 'responseIndex', 'inputIndex', 'candidateIndex', 'outputIndex',
  'contentIndex', 'sequenceNumber',
]);

// Reasoning is otherwise mandatory semantics; these exact leaves are the
// reviewed exceptions, and none of them names reasoning content or state.
const ADVISORY_REASONING_DEGRADATION_PATHS = new Set([
  'reasoning\u0000summary',
  'reasoning\u0000mode',
  'reasoning\u0000display',
]);

function canonicalPathSegments(path: string): readonly string[] {
  if (path === '$') return [];
  if (!path.startsWith('$')) throw new TypeError('path must begin with $');
  const segments: string[] = [];
  let offset = 1;
  while (offset < path.length) {
    if (path[offset] === '.') {
      const match = /^[A-Za-z_$][A-Za-z0-9_$]*/u.exec(path.slice(offset + 1));
      if (match === null) throw new TypeError('invalid dotted path segment');
      segments.push(match[0]);
      offset += match[0].length + 1;
      continue;
    }
    if (path[offset] === '[') {
      const remainder = path.slice(offset);
      const numeric = /^\[(0|[1-9][0-9]*)\]/u.exec(remainder);
      if (numeric !== null) {
        segments.push(numeric[1] ?? '');
        offset += numeric[0].length;
        continue;
      }
      const quoted = /^\[((?:"(?:[^"\\]|\\.)*")|(?:'(?:[^'\\]|\\.)*'))\]/u.exec(remainder);
      if (quoted === null || quoted[1] === undefined) throw new TypeError('invalid bracket path segment');
      const literal = quoted[1][0] === "'"
        ? `"${quoted[1].slice(1, -1).replaceAll('"', '\\"')}"`
        : quoted[1];
      let segment: unknown;
      try {
        segment = JSON.parse(literal);
      } catch {
        throw new TypeError('invalid quoted path segment');
      }
      if (typeof segment !== 'string' || segment.length === 0) throw new TypeError('invalid quoted path segment');
      segments.push(segment);
      offset += quoted[0].length;
      continue;
    }
    throw new TypeError('invalid path syntax');
  }
  return segments;
}

function validateDegradationPredicate(profile: ProviderProfile, index: number, predicate: ProviderConstraintPredicate): void {
  const clauses = [predicate.all, predicate.any, predicate.none].filter(
    (clause): clause is readonly ProviderRequestFeature[] => clause !== undefined,
  );
  if (clauses.length === 0 || clauses.some((clause) => clause.length === 0)) {
    throw new TypeError(`Provider profile "${profile.id}" degradation[${index}] has an empty predicate`);
  }
}

function degradationPredicateMatches(
  predicate: ProviderConstraintPredicate,
  features: ReadonlySet<ProviderRequestFeature>,
): boolean {
  return (predicate.all === undefined || predicate.all.every((feature) => features.has(feature)))
    && (predicate.any === undefined || predicate.any.some((feature) => features.has(feature)))
    && (predicate.none === undefined || predicate.none.every((feature) => !features.has(feature)));
}

// The only losses a profile may approve as sent unchanged: closed operational
// controls a model takes on the wire and ignores, each at its fixed path with
// the report code every host shares. The catalogue must still approve each
// one for the Group; strict refuses it. A forced tool choice is never one:
// a text answer cannot stand in for the tool call the caller required.
const FORWARD_UNHONOURED_CONTROLS: ReadonlyMap<string, string> = new Map([
  ['provider.degradation.tools.parallel_false_unhonoured', '$.parallelToolCalls'],
  ['provider.degradation.output.stop_sequences_unhonoured', '$.stop'],
  ['provider.degradation.reasoning.thinking_budget_unhonoured', '$.reasoning.budgetTokens'],
  ['provider.degradation.reasoning.effort_unhonoured', '$.reasoning.effort'],
]);

/** Validate profile-owned best-effort allowances and reject mandatory carriers. */
export function validateProviderDegradations(profile: ProviderProfile): void {
  const seen = new Set<string>();
  for (const [index, rule] of (profile.degradations ?? []).entries()) {
    validateDegradationPredicate(profile, index, rule.when);
    if (seen.has(rule.code)) throw new TypeError(`Provider profile "${profile.id}" has duplicate degradation code ${rule.code}`);
    seen.add(rule.code);
    if (!rule.code.startsWith('provider.degradation.')) {
      throw new TypeError(`Provider profile "${profile.id}" degradation[${index}] has an invalid code`);
    }
    if (rule.path.length === 0 || !rule.path.startsWith('$')) {
      throw new TypeError(`Provider profile "${profile.id}" degradation[${index}] has an invalid path`);
    }
    if (rule.semantic !== 'advisory' && rule.semantic !== 'operational') {
      throw new TypeError(`Provider profile "${profile.id}" degradation[${index}] has invalid semantic`);
    }
    if (rule.feature.length === 0 || rule.source.length === 0 || rule.reason.length === 0) {
      throw new TypeError(`Provider profile "${profile.id}" degradation[${index}] has an empty descriptor`);
    }
    if (rule.action === 'forward_unhonoured') {
      if (FORWARD_UNHONOURED_CONTROLS.get(rule.code) !== rule.path || rule.semantic !== 'operational' || rule.relatedPaths !== undefined) {
        throw new TypeError(`Provider profile "${profile.id}" degradation[${index}] forwards an unhonoured control outside the closed list`);
      }
      continue;
    }
    if (!['omit', 'approximate', 'provider_default', 'serialize'].includes(rule.action)) {
      throw new TypeError(`Provider profile "${profile.id}" degradation[${index}] has invalid action`);
    }
    const paths = [rule.path, ...(rule.relatedPaths ?? [])];
    let pathSegments: readonly (readonly string[])[];
    try {
      pathSegments = paths.map(canonicalPathSegments);
    } catch {
      throw new TypeError(`Provider profile "${profile.id}" degradation[${index}] has an invalid related path`);
    }
    if (paths.some((_path, pathIndex) => !(
      rule.semantic === 'advisory'
      && ADVISORY_REASONING_DEGRADATION_PATHS.has(pathSegments[pathIndex]?.join('\u0000') ?? '')
    ) && pathSegments[pathIndex]?.some((segment) => FORBIDDEN_DEGRADATION_SEGMENTS.has(segment)) === true)) {
      throw new TypeError(`Provider profile "${profile.id}" degradation[${index}] targets mandatory semantics`);
    }
  }
}

/** Return deterministic profile-approved degradations for the selected features. */
export function evaluateProviderDegradations(
  profile: ProviderProfile,
  features: ReadonlySet<ProviderRequestFeature>,
  policy: FidelityPolicy = 'strict',
): readonly FidelityDegradation[] {
  validateProviderDegradations(profile);
  if (policy === 'strict') return [];
  return (profile.degradations ?? [])
    .filter((rule) => degradationPredicateMatches(rule.when, features))
    .map((rule) => ({
      code: rule.code,
      path: rule.path,
      ...(rule.relatedPaths !== undefined ? { relatedPaths: rule.relatedPaths } : {}),
      feature: rule.feature,
      action: rule.action,
      source: rule.source,
      ...(rule.target !== undefined ? { target: rule.target } : {}),
      reason: rule.reason,
      providerProfileId: profile.id,
    }));
}

/** The degradation with the paths `found` relates to, where its rule says to name them. */
export function withNamedPaths(profile: ProviderProfile, degradation: FidelityDegradation, found: { readonly relatedPaths?: readonly string[] }): FidelityDegradation {
  const names = profile.degradations?.some((rule) => rule.code === degradation.code && rule.namesRelatedPaths === true) === true;
  return names && found.relatedPaths !== undefined ? { ...degradation, relatedPaths: found.relatedPaths } : degradation;
}

/** Convert matching unsupported issues into an explicit best-effort decision. */
export function applyProviderDegradations(
  profile: ProviderProfile,
  features: ReadonlySet<ProviderRequestFeature>,
  issues: readonly FidelityIssue[],
  policy: FidelityPolicy = 'strict',
): FidelityReport {
  const degradations = evaluateProviderDegradations(profile, features, policy);
  if (policy === 'strict' || degradations.length === 0) return fidelityReport(issues, policy);
  const approved = degradations.flatMap((degradation): readonly FidelityDegradation[] => {
    const issue = issues.find((candidate) => candidate.fidelity === 'unsupported'
      && candidate.code === degradation.code
      && (candidate.path === degradation.path || degradation.relatedPaths?.includes(candidate.path) === true));
    return issue === undefined ? [] : [withNamedPaths(profile, degradation, issue)];
  });
  const approvedByCode = new Map<string, FidelityDegradation>(approved.map((entry) => [entry.code, entry] as const));
  const remaining = issues.filter((issue) => {
    const degradation = approvedByCode.get(issue.code ?? '');
    return degradation === undefined
      || (issue.path !== degradation.path && degradation.relatedPaths?.includes(issue.path) !== true);
  });
  return fidelityReport(remaining, policy, approved);
}

/** Records the fidelity outcome for a provider profile; throws FidelityError when the report is unsupported. */
export function fidelityDecision(
  profile: ProviderProfile,
  report: FidelityReport,
  policy: FidelityPolicy = report.policy,
): FidelityDecision {
  if (report.fidelity === 'unsupported') throw new FidelityError(report.issues, 'request');
  return {
    policy,
    providerProfileId: profile.id,
    fidelity: report.fidelity,
    degradations: report.degradations,
    ...(report.issues.length === 0 ? {} : { issues: report.issues }),
  };
}

/** Reports an unsupported issue when the requested reasoning effort has no exact mapping in the profile. */
export function analyzeReasoningEffort(
  request: CanonicalResponseRequest,
  profile: ProviderProfile,
): FidelityReport {
  const effort = request.reasoning?.effort;
  if (effort === undefined || effort === null) return fidelityReport();
  const semantics = profile.reasoningEffort;
  let supported = false;
  if (typeof effort === 'number') {
    const numeric = semantics?.numeric;
    supported = numeric !== undefined
      && effort >= numeric.minimum
      && effort <= numeric.maximum
      && (numeric.integer !== true || Number.isInteger(effort));
  } else {
    supported = semantics?.named?.includes(effort) === true;
  }
  if (supported) return fidelityReport();
  return fidelityReport([{
    code: 'provider.reasoning_effort.unsupported',
    path: '$.reasoning.effort',
    feature: 'reasoning effort',
    fidelity: 'unsupported',
    reason: 'the selected provider profile does not declare an exact mapping for this effort',
    providerProfileId: profile.id,
  }]);
}

/** Throws TypeError when a provider profile is internally inconsistent. */
export function validateProviderProfile(profile: ProviderProfile): void {
  if (profile.continuationDomain !== undefined && profile.continuationDomain.trim().length === 0) {
    throw new TypeError(`Provider profile "${profile.id}" has an empty continuationDomain`);
  }
  const functionTools = profile.capabilities['function_tools'];
  if (functionTools !== undefined && functionTools !== 'unsupported' && profile.functionInputSchema === undefined) {
    throw new TypeError(
      `Provider profile "${profile.id}" advertises function-tool support without functionInputSchema semantics`,
    );
  }
  for (const [index, constraint] of (profile.constraints ?? []).entries()) {
    if (constraint.fidelity !== 'unsupported') {
      throw new TypeError(`Provider profile "${profile.id}" constraint[${index}] must be unsupported`);
    }
  }
  validateProviderDegradations(profile);
}

/** Validate the exact function definitions a provider plan would emit. */
export function analyzeFunctionInputSchemas(
  profile: ProviderProfile,
  targets: readonly FunctionInputSchemaTarget[],
): FidelityReport {
  validateProviderProfile(profile);
  const semantics = profile.functionInputSchema;
  if (semantics === undefined || targets.length === 0) return fidelityReport();

  const issues: FidelityIssue[] = [];
  for (const { tool, path, relatedPaths } of targets) {
    const common = {
      path,
      ...(relatedPaths !== undefined ? { relatedPaths } : {}),
      fidelity: 'unsupported' as const,
      providerProfileId: profile.id,
    };
    if (!Object.prototype.hasOwnProperty.call(tool, 'parameters')) {
      if (semantics.presence === 'required') {
        issues.push({
          ...common,
          code: 'provider.tool_schema.input_schema_required',
          feature: 'function input schema',
          reason: 'the selected provider profile requires a function input schema',
        });
      }
      continue;
    }
    if (tool.parameters === null) {
      if (semantics.nullability === 'non_null') {
        issues.push({
          ...common,
          code: 'provider.tool_schema.input_schema_non_null_required',
          feature: 'function input schema nullability',
          reason: 'the selected provider profile requires a non-null function input schema',
        });
      }
      continue;
    }
    if (semantics.topLevel === 'object' && tool.parameters?.['type'] !== 'object') {
      issues.push({
        ...common,
        code: 'provider.tool_schema.top_level_object_required',
        feature: 'function input schema top-level type',
        reason: 'the selected provider profile requires a literal top-level type of "object"',
      });
    }
  }
  return fidelityReport(issues);
}

function validatePredicate(profile: ProviderProfile, index: number, predicate: ProviderConstraintPredicate): void {
  const clauses = [predicate.all, predicate.any, predicate.none].filter(
    (clause): clause is readonly ProviderRequestFeature[] => clause !== undefined,
  );
  if (clauses.length === 0) {
    throw new TypeError(`Provider profile "${profile.id}" constraint[${index}] has an empty predicate`);
  }
  if (clauses.some((clause) => clause.length === 0)) {
    throw new TypeError(`Provider profile "${profile.id}" constraint[${index}] has an empty predicate clause`);
  }
}

/** Evaluate profile-owned constraints in declaration order. */
export function evaluateProviderConstraints(
  profile: ProviderProfile,
  features: ReadonlySet<ProviderRequestFeature>,
): FidelityReport {
  const issues: FidelityIssue[] = [];
  for (const [index, constraint] of (profile.constraints ?? []).entries()) {
    validatePredicate(profile, index, constraint.when);
    if (!degradationPredicateMatches(constraint.when, features)) continue;
    issues.push({
      code: constraint.code,
      path: constraint.diagnostic.path,
      ...(constraint.diagnostic.relatedPaths !== undefined
        ? { relatedPaths: constraint.diagnostic.relatedPaths }
        : {}),
      feature: constraint.diagnostic.feature,
      fidelity: constraint.fidelity,
      reason: constraint.diagnostic.reason,
      providerProfileId: profile.id,
    });
  }
  return fidelityReport(issues);
}

/** Creates an issue for a feature at a path that the provider cannot carry. */
export function unsupported(
  path: string,
  feature: string,
  reason?: string,
): FidelityIssue {
  return {
    path,
    feature,
    fidelity: 'unsupported',
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** Creates an issue for a feature at a path that is carried by a reversible transform. */
export function losslessTransform(
  path: string,
  feature: string,
  reason?: string,
): FidelityIssue {
  return {
    path,
    feature,
    fidelity: 'lossless_transform',
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** Throws FidelityError listing the unsupported issues in the report, if any. */
export function assertSupported(report: FidelityReport): void {
  const failures = report.issues.filter((issue) => issue.fidelity === 'unsupported');
  if (failures.length > 0) throw new FidelityError(failures);
}

/** Older stream readers reject extra fields. The opening header carries the
 * typed request details, and terminal events retain the readable reason. */
export function streamFidelityReport(decision: FidelityDecision | undefined): FidelityDecision | undefined {
  if (!decision?.degradations.some((loss) => loss.reasoning !== undefined)) return decision;
  return { ...decision, degradations: decision.degradations.map(({ reasoning: _reasoning, ...loss }) => loss) };
}
