import { isSchemaFailure, schemaFailureAsLength, schemaFailureError, schemaFailureMessage } from '@tokedex/codecs/anthropic';
import type { CanonicalResponse, FidelityDecision } from '@tokedex/core/ir';

export function gatewayFailure(body: unknown, policy: FidelityDecision['policy'] = 'strict'): FidelityDecision | undefined {
  const candidate = (body as { candidates?: { finishMessage?: string; finishReason?: string }[] } | null)?.candidates?.[0];
  if (candidate?.finishReason !== 'MAX_TOKENS' || candidate.finishMessage !== schemaFailureMessage) return undefined;
  return { policy, providerProfileId: 'anthropic.messages', fidelity: 'lossy_transform', degradations: [schemaFailureAsLength] };
}

export function toolReport(response: CanonicalResponse, report: FidelityDecision | undefined, sawCall = false, policy: FidelityDecision['policy'] = 'strict'): FidelityDecision | undefined {
  if (!isSchemaFailure(response.termination?.nativeReason)) return report;
  if (sawCall || response.termination?.details?.['hiddenToolCall'] === true || response.output.some((item) => item.type === 'function_call' || item.type === 'custom_tool_call')) throw schemaFailureError();
  if (report?.degradations.some((loss) => loss.code === schemaFailureAsLength.code)) return report;
  return { providerProfileId: 'anthropic.messages', policy, ...report,
    fidelity: 'lossy_transform', degradations: [...(report?.degradations ?? []), schemaFailureAsLength] };
}
