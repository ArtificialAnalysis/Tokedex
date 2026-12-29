import type { CompiledDeployment } from '@tokedex/provider-configuration';
import { canonicalJson, type JsonValue } from '@tokedex/provider-configuration/strategy';
import { requestedFileReferences } from '@tokedex/codecs/internal/input-modalities';
import { carriesFileReferences, fileReferenceRefusal } from '../admission/file-references.js';
import { providerAllowed } from '../contracts/provider-confinement.js';
import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import type { CredentialContext } from '../credentials/call-context.js';
import { type CompiledPublicGroup, approvalOf } from '../groups/approved-groups.js';
import type { GroupDirectory } from '../loading/group-directory.js';
import type { KeySelection } from '../credentials/key-selection.js';
import { type CandidateSet, modelGroupProviderContext } from '../groups/model-group-scope.js';

/**
 * The account a provider file ID lives in: the provider and the credential
 * the route reaches it through, whatever API of that provider serves the
 * request, so one OpenAI account over Chat and Responses is one account.
 */
export function fileReferenceAccount(deployment: CompiledDeployment, candidateId?: string): string {
  return JSON.stringify([
    deployment.providerId, deployment.providerTenantId,
    deployment.credentialResolverRef.kind, deployment.credentialResolverRef.reference, deployment.providerApiOrigin,
    ...(deployment.slots === undefined ? [] : [canonicalJson(deployment.slots as JsonValue), canonicalJson(deployment.slotResolverRefs ?? null)]),
    // Each listed key is treated as its own provider account.
    ...(candidateId === undefined ? [] : [{ candidateId }]),
  ]);
}

/** The provider wire whose own Files API keeps a file, and reads one back by its URI as `fileData`. */
export const GEMINI_FILE_STORE_DIALECT = 'google.generate-content';

/** Ties a request that names provider files to the one account that can read them. */
export class FileAffinity {
  readonly #directory: GroupDirectory;
  readonly #keys: KeySelection;

  constructor(directory: GroupDirectory, keys: KeySelection) {
    this.#directory = directory;
    this.#keys = keys;
  }

  /**
   * Binds a request's provider file references to the one account that can
   * read them, before any route is built. A file ID names no account, and
   * another account would read a different file or none, so across every
   * member the request may reach (each candidate and its fallback Groups,
   * ready or not, as for client-held provider state) the members whose wire
   * carries every reference must share one account. None refuses the route;
   * several refuse the reference as ambiguous. `capableMembers` then admits
   * only that account's members, so no retry, ranking, fallback or other
   * candidate can send a reference anywhere else. A continuation pinned to a
   * candidate or deployment that cannot read the references conflicts.
   */
  bindFileReferences(
    { candidates, modelGroup }: CandidateSet,
    request: CanonicalResponseRequest,
    context: CredentialContext,
    pin: { readonly candidate?: CompiledPublicGroup; readonly deploymentId?: string } = {},
  ): void {
    const references = requestedFileReferences(request);
    if (references.length === 0) return;
    const accounts = new Set<string>();
    const carriers = new Set<string>();
    for (const root of candidates) {
      const candidateContext = modelGroup === undefined ? context : modelGroupProviderContext(modelGroup, root, context);
      for (const group of this.#directory.reachableGroups(root)) for (const member of approvalOf(group).members) {
        if (!providerAllowed(candidateContext.providerConfinement, member.binding.deployment.providerId)) continue;
        if (!carriesFileReferences(group, member, references)) continue;
        for (const account of this.#keys.keyedIdentities(candidateContext, group.tenantId, member.binding.deployment, fileReferenceAccount)) accounts.add(account);
        carriers.add(member.deploymentId);
      }
    }
    if (accounts.size === 0) throw fileReferenceRefusal('router.file_reference.incompatible_route', references, 'No route of this model reaches a provider and account that can read this provider file reference.');
    if (accounts.size > 1) throw fileReferenceRefusal('router.file_reference.ambiguous_owner', references, 'This model is served through more than one account that could hold this provider file reference.');
    const pinnedCandidateCarries = pin.candidate === undefined || this.#directory.reachableGroups(pin.candidate).some((group) => (
      approvalOf(group).members.some((member) => carriers.has(member.deploymentId))
    ));
    if (!pinnedCandidateCarries || (pin.deploymentId !== undefined && !carriers.has(pin.deploymentId))) {
      throw fileReferenceRefusal('router.file_reference.affinity_conflict', references, 'The continuation is pinned to a target that cannot read this provider file reference.');
    }
  }
}
