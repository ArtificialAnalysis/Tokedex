import type { CanonicalResponseRequest, InputItem, ProviderRequestAnalysis } from '@tokedex/core/ir';

// Tokedex takes items in a Responses request's `instructions`. The provider's
// API takes only text there, but it places instructions before the input, so
// the items open the input instead. A stored conversation or prompt template
// would come between the two, so beside one they are refused.

/** Whether item-valued instructions can open the input without anything coming between them. */
const opensTheInput = (request: CanonicalResponseRequest): boolean =>
  request.previousResponseId == null && request.conversation == null && request.prompt == null;

/** The request with item-valued instructions as the first items of its input. */
export function withInstructionItemsInInput(request: CanonicalResponseRequest): CanonicalResponseRequest {
  const { instructions, ...rest } = request;
  if (!Array.isArray(instructions) || !opensTheInput(request)) return request;
  const input: readonly InputItem[] = typeof rest.input === 'string' ? [{ type: 'message', role: 'user', content: rest.input }] : rest.input as readonly InputItem[];
  return { ...rest, input: [...instructions as readonly InputItem[], ...input] };
}

/** `analyze` run over the request as it is sent, reporting at the paths the caller wrote. */
export function analyzedWithInstructionItems(
  request: CanonicalResponseRequest,
  analyze: (request: CanonicalResponseRequest) => ProviderRequestAnalysis,
): ProviderRequestAnalysis {
  const sent = withInstructionItemsInInput(request);
  const analysis = analyze(sent);
  if (sent === request) return analysis;
  const opening = (request.instructions as readonly InputItem[]).length;
  const own = (path: string): string => path.replace(/^\$\.input\[(\d+)\]/u, (_, index: string) => Number(index) < opening ? `$.instructions[${index}]`
    : typeof request.input === 'string' ? '$.input' : `$.input[${Number(index) - opening}]`);
  const placed = <Loss extends { readonly path: string; readonly relatedPaths?: readonly string[] }>(loss: Loss): Loss =>
    ({ ...loss, path: own(loss.path), ...(loss.relatedPaths === undefined ? {} : { relatedPaths: loss.relatedPaths.map(own) }) });
  return { ...analysis, issues: analysis.issues.map(placed), degradations: analysis.degradations.map(placed) };
}
