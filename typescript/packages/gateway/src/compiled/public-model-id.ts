// A public model id is the string clients send as `model`. Admin configuration
// and operator declarations both check it here, so they refuse the same values.

/** The compiled schemas' `publicModelId` bound in provider-configuration. */
export const PUBLIC_MODEL_ID_MAX_LENGTH = 512;

/** Category Cc: C0 controls and DEL, which the compiled schemas also refuse in opaque ids, and the C1 controls. */
const CONTROL_CHARACTER = /\p{Cc}/u;

// An id with something unseen in it could take a reserved prefix or be
// impossible to type back. These refuse the known cases: whitespace at either
// end, a line break, format or default-ignorable characters, the blank Braille
// pattern U+2800, two assigned characters that usually draw nothing (U+1D159
// and U+16FE4), the 66 noncharacters, unpaired surrogates and private-use
// characters. They do not make look-alike ids impossible, and other assigned
// characters a font draws blank are not listed. Unassigned code points are not
// tested: which ones are unassigned depends on the runtime's Unicode version.
// The noncharacters are fixed by the standard, so they are.
// `\s` covers every Unicode space separator as well as tab, line breaks and U+FEFF.
const EDGE_WHITESPACE = /^\s|\s$/u;
const LINE_SEPARATOR = /[\u2028\u2029]/u;
const INVISIBLE_CHARACTER = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Noncharacter_Code_Point}\u2800\u{1d159}\u{16fe4}]/u;
const UNPAIRED_SURROGATE = /\p{Cs}/u;
const PRIVATE_USE_CHARACTER = /\p{Co}/u;

export type PublicModelIdResult =
  | { readonly success: true; readonly data: string }
  | { readonly success: false; readonly problem: string };

export function parsePublicModelId(value: unknown): PublicModelIdResult {
  if (typeof value !== 'string') return { success: false, problem: 'must be a string' };
  if (value.length === 0) return { success: false, problem: 'must not be empty' };
  if (value.length > PUBLIC_MODEL_ID_MAX_LENGTH) {
    return { success: false, problem: `must be at most ${PUBLIC_MODEL_ID_MAX_LENGTH} characters` };
  }
  if (CONTROL_CHARACTER.test(value)) return { success: false, problem: 'must not contain control characters' };
  if (EDGE_WHITESPACE.test(value)) return { success: false, problem: 'must not start or end with whitespace' };
  if (LINE_SEPARATOR.test(value)) return { success: false, problem: 'must not contain line or paragraph separators' };
  if (INVISIBLE_CHARACTER.test(value)) return { success: false, problem: 'must not contain invisible characters' };
  if (UNPAIRED_SURROGATE.test(value)) return { success: false, problem: 'must not contain unpaired surrogates' };
  if (PRIVATE_USE_CHARACTER.test(value)) return { success: false, problem: 'must not contain private-use characters' };
  return { success: true, data: value };
}
