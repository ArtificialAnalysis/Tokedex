import type { CommandNode, ConstraintSpec } from './types.js';
import { field, option } from './builders.js';
import { tokenFile, peopleSafety } from './presets.js';

export const peopleOutput = (...names: string[]): CommandNode['output'] => ({ version: 1, fields: [
  ...names.map((name) => field(name, name === 'preview' ? 'write-preview|null' : 'masked-route-data',
    name === 'preview' ? 'Requested method, path and body only, with no diff and unchecked by the gateway; null after execution' : 'Gateway data after mandatory CLI masking; █ marks masked values')),
  field('notice', 'string', 'Present instead of data when masking withholds the entire result'),
] });

export const inviteDelivery = [tokenFile(), option('secretless', 'Explicitly discard the minted invitation link without displaying it; not a gateway mint flag', 'boolean')];

export const inviteConstraints: readonly ConstraintSpec[] = [
  { kind: 'atMostOne', options: ['token-file', 'secretless'] },
  { kind: 'requiredUnless', option: 'token-file', unlessAny: ['secretless', 'dry-run'] },
];

export const inviteSafety = `The gateway reveals a raw invitation URL once. Reserve a NEW owner-only 0600 --token-file before minting; existing files are never overwritten. The file contains the complete invitation link, never stdout, JSON, jq, hints or previews. Alternatively --secretless explicitly discards that link locally: the gateway still mints it, and no secretless field is sent. Masked or malformed links are never reported as delivered. Delivery failure or an uncertain write requires private state inspection, never blind repetition; no credential fallback is printed. ${peopleSafety}`;
