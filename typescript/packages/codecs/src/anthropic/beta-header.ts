// The `anthropic-beta` request header, admitted as bounded header tokens. The
// gateway keeps them beside the native body.

export const ANTHROPIC_BETA_HEADER = 'anthropic-beta';
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const MAX_BETAS = 16;
const MAX_BETA_LENGTH = 64;

/** The header's comma-separated values, or undefined when any value is out of bounds. */
export function parseAnthropicBetaHeader(value: string): readonly string[] | undefined {
  const betas = value.split(',').map((beta) => beta.trim());
  if (betas.length > MAX_BETAS || betas.some((beta) => beta.length > MAX_BETA_LENGTH || !HEADER_TOKEN.test(beta))) return undefined;
  return Object.freeze(betas);
}
