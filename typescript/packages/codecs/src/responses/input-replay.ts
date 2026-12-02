import { FidelityError } from '@tokedex/core/ir';

export const IMAGE_GENERATION_REPLAY_ISSUE =
  'image-generation-replay-unsupported';
export const IMAGE_GENERATION_REPLAY_REFUSAL =
  'the router does not accept a replayed image_generation_call: the provider does not keep image_generation_call items when store is false, so they cannot be replayed; send the image back as an input_image instead, or drop the item';

/** Refuse before decoding item fields, so raw and public-shaped calls agree. */
export function assertResponsesInputReplay(
  input: unknown,
  path = '$.input',
): void {
  if (!Array.isArray(input)) return;
  for (const [index, item] of (input as readonly unknown[]).entries()) {
    if (
      item !== null &&
      typeof item === 'object' &&
      'type' in item &&
      (item.type === 'image_generation_call' ||
        (item.type === 'opaque' &&
          'dialect' in item &&
          item.dialect === 'openai.responses' &&
          'nativeType' in item &&
          item.nativeType === 'image_generation_call'))
    ) {
      throw new FidelityError(
        [
          {
            path: `${path}[${index}]`,
            feature: IMAGE_GENERATION_REPLAY_REFUSAL,
            code: IMAGE_GENERATION_REPLAY_ISSUE,
            fidelity: 'unsupported',
          },
        ],
        'request',
      );
    }
  }
}
