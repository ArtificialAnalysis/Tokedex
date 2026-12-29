import { REASONING_EFFORTS } from '../types.js';
import { type ConfigurationErrorData, ConfigurationError } from '../errors.js';
import type { ProviderClient } from '../provider.js';
import type { ProviderProfile, ProviderRequestAnalysis, ProviderRequestFeature } from '../ir/provider-contract.js';
import type { CanonicalResponseRequest } from '../ir/request.js';
import type {
  FidelityPolicy,
  FidelityDegradation,
  FidelityIssue,
  FidelityDecision,
} from '../ir/fidelity-types.js';
import {
  analyzeReasoningEffort,
  evaluateProviderDegradations,
  mergeFidelityReports,
  applyProviderDegradations,
  fidelityReport,
  fidelityDecision,
  withNamedPaths,
} from '../ir/fidelity.js';
import type { Route } from '../router.js';
import type { CandidateExecutionHooks } from './options.js';
import { assertCanonicalResponseRequest } from '../ir/validate.js';
import { admissionVeto } from './attempt.js';

/** A mistake in the provider's code, not in the request. */
export function providerAuthorError(
  provider: AdmissionProvider,
  message: string,
): ConfigurationErrorData {
  return {
    kind: "Configuration",
    subkind: "ProviderAuthorBug",
    message: `${provider.name}: ${message}`,
  };
}

/** What admission reads from a provider: its declared profile and analyzer. */
export type AdmissionProvider = Pick<ProviderClient, "name" | "profile" | "analyzeRequest">;

/** The provider's profile, or a permissive one for a provider that declares none. */
export function effectiveProviderProfile(provider: AdmissionProvider): ProviderProfile {
  return (
    provider.profile ?? {
      id: provider.name,
      provider: provider.name,
      dialect: "openai.responses",
      capabilities: {},
      usage: {
        inputTokens: "cache_inclusive",
        outputTokens: "reasoning_inclusive",
        streaming: "cumulative",
      },
      // Providers that predate ProviderProfile have no declared reasoning
      // semantics. Keep the legacy unprofiled route permissive while still
      // routing its analyzer output through the central admission boundary.
      reasoningEffort: {
        named: [...REASONING_EFFORTS],
        numeric: {
          minimum: Number.MIN_SAFE_INTEGER,
          maximum: Number.MAX_SAFE_INTEGER,
        },
      },
    }
  );
}

/** The policy for a call: strict when either the request or the caller asks for it. */
export function requestFidelityPolicy(
  request: CanonicalResponseRequest,
  explicit?: FidelityPolicy,
): FidelityPolicy {
  return request.fidelity === "strict" || explicit === "strict" ? "strict" : "best_effort";
}

function degradationMatches(
  candidate: FidelityDegradation,
  approved: FidelityDegradation,
): boolean {
  return (
    candidate.code === approved.code &&
    (candidate.path === approved.path ||
      approved.relatedPaths?.includes(candidate.path) === true)
  );
}

function unapprovedDegradationIssue(
  degradation: FidelityDegradation,
  profile: ProviderProfile,
): FidelityIssue {
  return {
    code: "provider.fidelity.unapproved_degradation",
    path: degradation.path,
    ...(degradation.relatedPaths !== undefined
      ? { relatedPaths: degradation.relatedPaths }
      : {}),
    feature: degradation.feature,
    fidelity: "unsupported",
    providerProfileId: profile.id,
    reason:
      "provider analyzer returned a degradation not declared by the selected provider profile",
  };
}

function normalizeAnalyzerFidelity(
  profile: ProviderProfile,
  providerAnalysis: ProviderRequestAnalysis,
  effort: ReturnType<typeof analyzeReasoningEffort>,
  policy: FidelityPolicy,
): ProviderRequestAnalysis {
  const approved = evaluateProviderDegradations(
    profile,
    providerAnalysis.features,
    policy,
  );
  const retained: FidelityDegradation[] = [];
  const analyzerIssues: FidelityIssue[] = [];
  for (const candidate of providerAnalysis.degradations) {
    const match = approved.find((entry) =>
      degradationMatches(candidate, entry),
    );
    if (match !== undefined) retained.push(withNamedPaths(profile, match, candidate));
    else analyzerIssues.push(unapprovedDegradationIssue(candidate, profile));
  }

  // Analyzer reports are untrusted input to the central admission boundary.
  // A lossy issue is never implicitly admissible; an exact profile rule is the
  // only path by which best-effort may remove it below.
  const normalizedIssues = providerAnalysis.issues.map((issue) =>
    issue.fidelity === "lossy_transform"
      ? { ...issue, fidelity: "unsupported" as const }
      : issue,
  );
  const normalizedHasUnsupported = normalizedIssues.some(
    (issue) => issue.fidelity === "unsupported",
  );
  const normalizedHasLossy = providerAnalysis.degradations.length > 0;
  const scalarFidelityIssue =
    providerAnalysis.fidelity === "unsupported" && !normalizedHasUnsupported
      ? [
          {
            code: "provider.fidelity.invalid_analysis",
            path: "$",
            feature: "provider fidelity analysis",
            fidelity: "unsupported" as const,
            providerProfileId: profile.id,
            reason:
              "provider analyzer reported unsupported without a structured issue",
          },
        ]
      : providerAnalysis.fidelity === "lossy_transform" && !normalizedHasLossy
        ? [
            {
              code: "provider.fidelity.invalid_analysis",
              path: "$",
              feature: "provider fidelity analysis",
              fidelity: "unsupported" as const,
              providerProfileId: profile.id,
              reason:
                "provider analyzer reported a lossy mapping without a profile-approved degradation",
            },
          ]
        : [];
  const merged = mergeFidelityReports(
    {
      ...providerAnalysis,
      issues: [...normalizedIssues, ...analyzerIssues, ...scalarFidelityIssue],
    },
    effort,
  );
  const applied = applyProviderDegradations(
    profile,
    providerAnalysis.features,
    merged.issues,
    policy,
  );
  const degradations = [...retained, ...applied.degradations].filter(
    (entry, index, all) =>
      all.findIndex(
        (candidate) =>
          candidate.code === entry.code && candidate.path === entry.path,
      ) === index,
  );
  return {
    ...fidelityReport(applied.issues, policy, degradations),
    features: providerAnalysis.features,
  };
}

/** The request as one route would receive it, and what that provider would change in it. */
export function prepareAndAnalyzeCandidate(
  route: Route,
  candidateRequest: CanonicalResponseRequest,
  policy: FidelityPolicy,
  options: CandidateExecutionHooks,
) {
  const routedRequest = localRequest(() =>
    options.prepareCandidateRequest?.(candidateRequest, route) ??
    candidateRequest);
  const analysis = localRequest(() => analyzeCandidate(route.provider, routedRequest, policy));
  return { routedRequest, analysis };
}

/** What a provider would change in or refuse from a request, by its analyzer and its profile. */
export function analyzeCandidate(
  provider: AdmissionProvider,
  request: CanonicalResponseRequest,
  policy: FidelityPolicy,
): ProviderRequestAnalysis {
  const analyzeRequest = provider.analyzeRequest;
  const profile = provider.profile;
  if (
    analyzeRequest === undefined &&
    ((profile?.constraints?.length ?? 0) > 0 ||
      (profile?.degradations?.length ?? 0) > 0)
  ) {
    throw new ConfigurationError(
      providerAuthorError(
        provider,
        "declares provider constraints but does not implement canonical analyzeRequest()",
      ),
    );
  }
  const providerAnalysis =
    analyzeRequest !== undefined
      ? analyzeRequest.call(provider, request, policy)
      : { ...fidelityReport(), features: new Set<ProviderRequestFeature>() };
  const effectiveProfile = effectiveProviderProfile(provider);
  const effort = analyzeReasoningEffort(request, effectiveProfile);
  const existingCodes = new Set(
    providerAnalysis.issues
      .map((issue) => issue.code)
      .filter((code): code is string => code !== undefined),
  );
  const newEffortIssues = effort.issues.filter(
    (issue) => issue.code === undefined || !existingCodes.has(issue.code),
  );
  return normalizeAnalyzerFidelity(
    effectiveProfile,
    providerAnalysis,
    fidelityReport(newEffortIssues, policy),
    policy,
  );
}

/** The issues without exact repeats, in order. */
export function uniqueFidelityIssues(
  issues: readonly FidelityIssue[],
): FidelityIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = JSON.stringify(issue);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Admit a canonical request to one provider the way `respond` admits a route
 * candidate. A provider that serves the Chat lane's `chat()`/`stream()`
 * through its canonical encoder admits there with this, so both lanes refuse
 * the same requests and disclose the same transforms.
 */
export function admitProviderRequest(
  provider: AdmissionProvider,
  request: CanonicalResponseRequest,
  fidelity?: FidelityPolicy,
): FidelityDecision {
  assertCanonicalResponseRequest(request);
  const policy = requestFidelityPolicy(request, fidelity);
  return fidelityDecision(effectiveProviderProfile(provider), analyzeCandidate(provider, request, policy), policy);
}

/** Runs request preparation, so a failure there is never reported as an admitted attempt's. */
export function localRequest<T>(run: () => T): T {
  try { return run(); }
  catch (error) { throw admissionVeto(error); }
}
