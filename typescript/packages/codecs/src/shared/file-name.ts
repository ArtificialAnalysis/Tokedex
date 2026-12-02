import type { CanonicalResponseRequest, FidelityIssue, InputContentPart } from '@tokedex/core/ir';
import { inputParts, type LocatedInputPart } from './input-parts.js';

export type InputFilePart = Extract<InputContentPart, { type: 'input_file' }>;

export function isImageFile(part: InputFilePart): boolean {
  return part.source.mediaType?.trim().toLowerCase().startsWith('image/') === true;
}

// A file's name reaches the model only where the target has a field for it.
// Elsewhere the file is still sent whole, so the dropped name is disclosed
// rather than refused: a name labels a file and is not its content, and the
// router already sends OpenAI the name it requires when a caller gave none. A
// degradation would refuse every strict request that names a file to such a
// target, every named file to Gemini included. One issue covers the request,
// so a long conversation cannot outgrow the fidelity report header.

export function omittedFileNameIssues(
  request: CanonicalResponseRequest,
  code: `provider.${string}.file_name_omitted`,
  reason: string,
  omits: (part: InputFilePart, carrier: LocatedInputPart['carrier']) => boolean,
): FidelityIssue[] {
  const paths = inputParts(request).flatMap(({ part, path, carrier }) => part.type === 'input_file' && part.filename && omits(part, carrier)
    ? [`${path}.filename`]
    : []);
  if (paths.length === 0) return [];
  const sent = paths.length === 1 ? 'one file is sent without its name' : `${paths.length} files are sent without their names`;
  return [{ code, path: paths[0]!, feature: 'file name', fidelity: 'native', reason: `${reason}, so ${sent}.` }];
}
