import { option } from './builders.js';
import type { ConstraintSpec } from './types.js';
import { commandName } from '../command-name.js';

export const write = { effect: 'write', target: 'http', availability: 'not-implemented' } as const;

export const safeInput = [option('value-file', 'Read a credential only from this file', 'path'),
  option('value-stdin', 'Read a credential from standard input', 'boolean')];

export const safeInputConstraint: ConstraintSpec = { kind: 'atMostOne', options: ['value-file', 'value-stdin'] };

export const tokenFile = () => option('token-file', 'New owner-only token file; never overwrite an existing path', 'path');

export const secretless = () => option('secretless', 'Create an offer without issuing a token', 'boolean');

export const modelPolicy = [
  { ...option('allowed-model', `Exact public model id from ${commandName} models list; repeat for multiple ids`), repeatable: true },
  option('all-models', 'Request every model allowed by workspace policy', 'boolean'),
];

export const providerPolicy = [
  { ...option('allowed-provider', 'Exact catalogue provider id; repeat for multiple ids'), repeatable: true },
  option('all-providers', 'Remove the additional key restriction; workspace provider policy still applies', 'boolean'),
];

export const notPolicyMasked = 'Checked booleans, values the CLI sets itself and its source field (where present) print unmasked; source is only checked to exclude the token.';

const maskedPublicOutput = `Secrets in the output are masked, judged against the whole request and gateway reply, before --json selects fields or --jq runs; █ marks a masked value. ${notPolicyMasked}`;

export const maskedRead = `${maskedPublicOutput} A reply that exceeds the masking limits fails with OUTPUT_MASK_LIMIT (exit 7) and prints no values.`;

export const maskedWrite = `${maskedPublicOutput} The request is masked on its own first; if it exceeds the masking limits, the command fails with OUTPUT_MASK_LIMIT (exit 7) and sends nothing. A --dry-run preview has no reply, so it is masked against the request and TOKEDEX_TOKEN (when set) only. If the gateway accepts a write but its reply exceeds the limits, the command exits 1 with its applied-but-invalid error and prints no values; a preview that exceeds them fails with OUTPUT_MASK_LIMIT (exit 7).`;

export const publicRequestSafety = 'Values you pass are checked against TOKEDEX_TOKEN (when set) and the gateway\'s token prefixes; under --dry-run a token saved only in a profile cannot be compared, because the profile is not read.';

export const peopleSafety = 'Every value in the reply is masked before --json, --jq or any other output, and masking fails closed; a secret under an ordinary-looking name cannot be recognised. Under --dry-run a write shows its method, path and body with no diff, unchecked by the gateway, and sends no request, reads no credential or profile and writes no file. Invalid input is refused before anything happens. The gateway still decides permissions, which roles you may grant and which people an identity provider owns; changes to admin-level people need a dashboard session with a fresh sign-in, which this token-only CLI cannot provide. The CLI never escalates or retries.';

export const gatewayInfoMasking = (literals: string) => `Every printed value comes from one fail-closed masking pass over the request, the whole gateway reply (including fields the CLI drops) and the CLI's projection, before selection/jq; █ marks masked values. ${literals} A reply that cannot be masked within the fixed limits fails with OUTPUT_MASK_LIMIT (exit 7) and no values; a malformed reply fails with INVALID_RESPONSE (exit 7). --dry-run still performs this read.`;

export const gatewayInfoExamples = (path: string, fields: string) => [
  { command: `${commandName} ${path} --json`, description: 'Read the masked public projection as versioned JSON' },
  { command: `${commandName} ${path} --json=${fields}`, description: 'Select declared output fields' },
];
