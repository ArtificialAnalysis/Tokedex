import { ProviderError } from '@tokedex/core';
import { builtInToolOfPart, geminiBuiltInTools, isGeminiServerToolItem } from '@tokedex/codecs/google';
import { namesCaller } from '@tokedex/codecs/internal/conversation-details';
import { FidelityError, type CanonicalResponseRequest, type OutputContentPart, type OutputItem } from '@tokedex/core/ir';
import { sendsRawTools } from './hosted-search.js';
import { inputToolFamily, nativeInputTypes, toolDeclarations } from '../contracts/tool-families.js';

/** Whether the request asked for an item, or a part of one. Any may be answered with text, reasoning and calls to the caller's own tools. */
function requested(item: OutputItem | OutputContentPart, request: CanonicalResponseRequest): boolean {
  if ('nativeType' in item && isGeminiServerToolItem(item)) {
    const enabled = geminiBuiltInTools(request);
    const tool = builtInToolOfPart(item);
    return tool === undefined ? enabled.size > 0 : enabled.has(tool);
  }
  const declares = (types: readonly string[]): boolean => toolDeclarations(request).some(({ tool }) => types.includes(tool.type));
  switch (item.type) {
    case 'reasoning': case 'output_text': case 'refusal': case 'reasoning_text': return true;
    case 'output_audio': return request.modalities?.includes('audio') === true;
    case 'output_media': return false;
    case 'message': return typeof item.content === 'string' || item.content.every((part) => requested(part, request));
    // Only a tool in a namespace has its name, and only a program of the provider's own is a call's caller.
    case 'function_call': case 'custom_tool_call': return (item.namespace === undefined || declares(['namespace'])) && (!namesCaller(item) || declares(['programmatic']));
    case 'compaction': case 'context_compaction': return (request.contextManagement ?? []).length > 0;
    default: return nativeInputTypes(item).some((type) => {
      const family = inputToolFamily(type);
      return family !== undefined && family.id !== 'function' && family.id !== 'custom' && declares(family.declarationTypes);
    });
  }
}

/**
 * The error for an answer the client API could not hold. The caller is told of
 * a limit of that API only for output the request asked for. Raw fields may
 * ask for any. Whatever else the provider sent is the provider's doing, so the
 * answer is an invalid provider response and never the caller's mistake.
 */
export function answerEncodingError(error: unknown, request: CanonicalResponseRequest, output: readonly (OutputItem | OutputContentPart)[], provider: string): unknown {
  if (!(error instanceof FidelityError) || error.phase !== 'response' || sendsRawTools(request)) return error;
  if (output.every((item) => requested(item, request))) return error;
  return new ProviderError({
    kind: 'Provider', subkind: 'ServerError', provider, model: request.model, invalidResponse: true,
    clientSafeDetail: 'response holds output the request did not ask for',
    message: `${provider}: upstream response holds output the request did not ask for`,
  });
}
