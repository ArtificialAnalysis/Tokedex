import type {
  CanonicalResponseRequest,
  ContinuationLookupReference,
  InputItem,
  ProviderContinuationLease,
} from '@tokedex/core/ir';
import { hasPublicToolReplayHandles } from './public-tool-replay.js';

function holdsProviderState(item: InputItem): boolean {
  if (item.providerState !== undefined) return true;
  if ((item.type === 'reasoning' || item.type === 'compaction' || item.type === 'context_compaction')
    && typeof item.encryptedContent === 'string' && item.encryptedContent.length > 0) return true;
  if (item.type === 'message') return Array.isArray(item.content) && item.content.some((part) => part.providerState !== undefined);
  if (item.type === 'reasoning') return [...item.content, ...item.summary].some((part) => part.providerState !== undefined);
  return false;
}

/** The distinct credentials a request can be served under. */
export interface ReachableCredentials {
  readonly count: number;
  /**
   * How many of them are sent the state an item holds, where a provider may
   * take it only under the key it was issued to. A Group whose members
   * span continuation domains counts once: a host refuses state another
   * issued, and the Group retries that refusal on a member of the other
   * domain, so the state reaches the host that signed it.
   */
  readonly sent: (item: InputItem, request: CanonicalResponseRequest) => number;
}

/**
 * Admission after the exact authenticated owner and public namespace lookup.
 * Client-held provider state is admitted only when every reachable deployment
 * that is sent it shares one credential: providers accept it across models on
 * one key, but whether they accept it under another key is unproven. A
 * deployment that cannot read the state never gets it, and one that takes it
 * under any key has nothing to prove.
 *
 * A public tool handle needs its lease only where custody could hold one
 * (`custodyHolder`). Any other target, such as a Claude Group a client
 * switched to after Gemini made the call, never had its state and needs
 * none, so the handle is an opaque call id there.
 */
export function unleasedToolResultsAdmissible(
  request: CanonicalResponseRequest,
  references: readonly ContinuationLookupReference[],
  leases: readonly ProviderContinuationLease[],
  credentials: ReachableCredentials,
  custodyHolder: boolean,
): boolean {
  if (references.length === 0 || leases.length !== 0 || credentials.count < 1
    || references.some((reference) => reference.key.type !== 'tool_call')) return false;
  const items: readonly InputItem[] = Array.isArray(request.input) ? request.input : [];
  const instructions: readonly InputItem[] = Array.isArray(request.instructions) ? request.instructions : [];
  if ([...items, ...instructions].some((item) => item.type === 'item_reference')) return false;
  if (custodyHolder && (hasPublicToolReplayHandles(request.input) || references.some((reference) => reference.key.type === 'tool_call'
    && hasPublicToolReplayHandles([{ type: 'function_call_output', callId: reference.key.callId, output: '' }])))) return false;
  return credentials.count === 1
    || [...items, ...instructions].every((item) => !holdsProviderState(item) || credentials.sent(item, request) <= 1);
}
