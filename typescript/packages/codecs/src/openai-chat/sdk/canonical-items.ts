import { type ResponseCoordinate, type CanonicalInput, type InputItem, FidelityError, type OutputItem, type OutputContentPart } from '@tokedex/core/ir';

export function singleCoordinate(): readonly ResponseCoordinate[] {
  return [{ responseIndex: 0, inputIndex: 0, candidateIndex: 0 }];
}

export function canonicalInputItems(
  input: CanonicalInput,
): readonly InputItem[] {
  if (Array.isArray(input)) return input as readonly InputItem[];
  throw new FidelityError([
    { path: "$.input", feature: "non-item input", fidelity: "unsupported" },
  ]);
}

export function outputItemContent(
  item: OutputItem,
): readonly OutputContentPart[] {
  return item.type === "message" &&
    item.role === "assistant" &&
    Array.isArray(item.content)
    ? item.content
    : [];
}
