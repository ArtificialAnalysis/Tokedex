import { VERTEX_HOSTS } from '../vertex-hosts.js';
import type { CompiledDeployment } from '../schemas.js';

// The public lanes reviewed for a provider dialect that can sign its
// reasoning. Bedrock Converse does, and a Group that replays signed state is
// reviewed on Responses alone. A Group that admits none has nothing to lose,
// so it may serve Chat and Messages too. No other lane is reviewed.
const SIGNING_DIALECT_LANES: Readonly<Record<string, { readonly signed: readonly string[]; readonly unsigned: readonly string[] }>> = Object.freeze({
  'bedrock.converse': {
    signed: ['openai.responses'],
    unsigned: ['anthropic.messages', 'openai.chat-completions', 'openai.responses'],
  },
});

export function assertLaneCarriesSignedState(label: string, clientDialectId: string, providerDialectId: string, capabilities: readonly string[]): void {
  const lanes = Object.hasOwn(SIGNING_DIALECT_LANES, providerDialectId) ? SIGNING_DIALECT_LANES[providerDialectId]! : undefined;
  if (lanes === undefined) return;
  const signed = capabilities.some((id) => SIGNED_REPLAY_CAPABILITIES.includes(id));
  if (!(signed ? lanes.signed : lanes.unsigned).includes(clientDialectId)) {
    throw new Error(`${label} serves ${providerDialectId} on ${clientDialectId}, which can't carry Bedrock signed reasoning state yet: no reviewed projection carries or discloses it there, so a signed follow-up would lose its reasoning. Serve this provider dialect on an openai.responses Group.`);
  }
}

// Signed replay on Vertex is admitted per row, by what a probe showed each
// host accepting. Claude on Vertex signs with the Anthropic API's state types,
// and Vertex, the Anthropic API, Bedrock and Azure each accept the others'
// untampered signed thinking and refuse a tampered or missing signature, so
// Claude on Vertex shares the Anthropic Messages continuation domain and admits
// what the Anthropic API admits. Gemini on Vertex admits signed tool
// continuations, as the Gemini API does: its signatures are replayed as Google
// returned them. Google refuses a Gemini API signature on Vertex and a Vertex
// signature on the Gemini API ("Invalid thought signature", "Corrupted thought
// signature"), on function call and text parts alike, though not for every
// model in both directions. So the two hosts hold separate continuation
// domains, and a Group may serve both (`mixesContinuationDomains`): the engine
// retries a refused signature on a member of the other domain. Signed and
// redacted reasoning on Gemini on Vertex stay unreviewed. Partner models on
// Vertex speak Chat, which carries no signed state.
const SIGNED_REPLAY_CAPABILITIES: readonly string[] = ['reasoning.signed-state', 'reasoning.redacted-state', 'continuation.signed-tool-state'];

const VERTEX_SIGNED_CAPABILITIES_BY_DIALECT: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'google.generate-content': ['continuation.signed-tool-state'],
  'anthropic.messages': SIGNED_REPLAY_CAPABILITIES,
  'openai.chat-completions': [],
});

const VERTEX_SIGNED_CAPABILITIES: ReadonlyMap<string, readonly string[]> = new Map(VERTEX_HOSTS.map((host) => [
  host.implementationId,
  Object.hasOwn(VERTEX_SIGNED_CAPABILITIES_BY_DIALECT, host.providerDialectId) ? VERTEX_SIGNED_CAPABILITIES_BY_DIALECT[host.providerDialectId]! : [],
]));

export function assertSignedReplayReviewed(label: string, members: readonly CompiledDeployment[], capabilities: readonly string[]): void {
  const signed = capabilities.filter((id) => SIGNED_REPLAY_CAPABILITIES.includes(id));
  if (signed.length === 0) return;
  for (const member of members) {
    const admitted = VERTEX_SIGNED_CAPABILITIES.get(member.trustedImplementationId);
    if (admitted === undefined) continue;
    const capability = signed.find((id) => !admitted.includes(id));
    if (capability !== undefined) {
      throw new Error(`${label} admits ${capability} on ${member.trustedImplementationId}, whose signed replay isn't reviewed: its signatures share the direct API's state types and no public carrier records which host issued one. Select no signed replay behavior for this Group until that is reviewed.`);
    }
  }
}
