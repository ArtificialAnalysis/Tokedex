import type { CanonicalResponseRequest } from '@tokedex/core/ir';
import { requestedFileReferences } from '../shared/file-reference.js';

/** The `anthropic-beta` value the Messages API requires beside a Files API file reference. */
export const ANTHROPIC_FILES_API_BETA = 'files-api-2025-04-14';

/** Whether the request sends an uploaded file by its Files API ID, which needs the Files API beta. */
export function sendsAnthropicFileReference(request: CanonicalResponseRequest): boolean {
  return requestedFileReferences(request).some((reference) => reference.carrier === 'file_id' && reference.part !== 'code_interpreter_container'
    && (reference.provider === undefined || reference.provider === 'anthropic'));
}

/**
 * The betas a Messages request is sent with: the caller's own, joined by the
 * Files API beta when the request sends an uploaded file by ID.
 */
export function withAnthropicFilesApiBeta(request: CanonicalResponseRequest, betas: readonly string[] | undefined): readonly string[] | undefined {
  if (!sendsAnthropicFileReference(request) || betas?.includes(ANTHROPIC_FILES_API_BETA) === true) return betas;
  return [...(betas ?? []), ANTHROPIC_FILES_API_BETA];
}
