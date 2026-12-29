import { ProviderError } from '@tokedex/core';
import { builtInToolOfPart, GEMINI_BUILT_IN_TOOLS_EXTENSION, geminiBuiltInTools, isGeminiServerToolItem } from '@tokedex/codecs/google';
import { FidelityError, type CanonicalResponseRequest, type OutputItem } from '@tokedex/core/ir';
import { inputToolFamily, nativeInputTypes, toolDeclarations } from '../contracts/tool-families.js';

/** Whether a request hands the provider raw fields that enable tools of its own, whose items cannot be told apart. */
function sendsRawTools(request: CanonicalResponseRequest): boolean {
  const { [GEMINI_BUILT_IN_TOOLS_EXTENSION]: _builtIn, ...extensions } = request.extensions ?? {};
  return [...Object.values(request.providerOptions?.other ?? {}), ...Object.values(extensions)].some((bag) => bag?.['tools'] !== undefined || bag?.['mcp_servers'] !== undefined)
    || (request.providerOptions?.anthropic?.mcpServers ?? []).length > 0;
}

/** Whether an item is a tool run on the provider's side that nothing in the request asked for. */
function unrequested(item: OutputItem, request: CanonicalResponseRequest): boolean {
  if (isGeminiServerToolItem(item)) {
    const enabled = geminiBuiltInTools(request);
    const tool = builtInToolOfPart(item);
    return tool === undefined ? enabled.size === 0 : !enabled.has(tool);
  }
  // Claude's hosted tools have no canonical declaration: only raw fields enable them.
  if (item.type === 'opaque' && item.dialect === 'anthropic.messages') return /_tool_(?:use|result)$/u.test(item.nativeType);
  const families = nativeInputTypes(item).flatMap((type) => inputToolFamily(type) ?? []).filter((family) => family.id !== 'function' && family.id !== 'custom');
  return families.length > 0 && !toolDeclarations(request).some(({ tool }) => families.some((family) => family.declarationTypes.includes(tool.type)));
}

/**
 * The error for an answer the client API could not hold. A tool run nobody
 * asked for is the provider's doing, so it is an invalid provider response and
 * never the caller's mistake. Any other loss keeps its own error.
 */
export function answerEncodingError(error: unknown, request: CanonicalResponseRequest, output: readonly OutputItem[], provider: string): unknown {
  if (!(error instanceof FidelityError) || error.phase !== 'response' || sendsRawTools(request)) return error;
  if (!output.some((item) => unrequested(item, request))) return error;
  return new ProviderError({
    kind: 'Provider', subkind: 'ServerError', provider, model: request.model, invalidResponse: true,
    clientSafeDetail: 'response holds a tool run the request did not ask for',
    message: `${provider}: upstream response holds a tool run the request did not ask for`,
  });
}
