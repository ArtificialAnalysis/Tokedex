import { type RequestedFileReference, carriesFileReference } from '@tokedex/codecs/internal/input-modalities';
import { memberSlice } from '@tokedex/provider-configuration/group-operations';
import type { CompiledGroupMember, CompiledPublicGroup } from '../groups/approved-groups.js';
import { CompiledFidelityRefusal } from '../groups/compiled-group-errors.js';

type FileReferenceRefusalCode = 'router.file_reference.incompatible_route' | 'router.file_reference.ambiguous_owner' | 'router.file_reference.affinity_conflict';

export function fileReferenceRefusal(code: FileReferenceRefusalCode, references: readonly RequestedFileReference[], reason: string): CompiledFidelityRefusal {
  const [first, ...rest] = references.map((reference) => reference.path);
  return new CompiledFidelityRefusal([{
    code, path: first ?? '$', feature: 'provider file reference', fidelity: 'unsupported', reason,
    ...(rest.length === 0 ? {} : { relatedPaths: rest }),
  }], code === 'router.file_reference.ambiguous_owner' ? 'file-reference-ambiguous-owner' : 'file-reference-incompatible-route');
}

/** Whether a member's own provider wire can send every provider file reference the request carries. */
export function carriesFileReferences(group: CompiledPublicGroup, member: CompiledGroupMember, references: readonly RequestedFileReference[]): boolean {
  if (references.length === 0) return true;
  const deployment = member.binding.deployment;
  const operation = deployment.operations.find((candidate) => candidate.operationId === memberSlice(group.group, member.binding.deployment).operationId);
  return operation !== undefined && references.every((reference) => carriesFileReference({ providerId: deployment.providerId, providerDialectId: operation.providerDialectId }, reference));
}
