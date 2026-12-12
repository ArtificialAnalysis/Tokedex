import type { CanonicalResponseRequest, InputItem } from '@tokedex/core/ir';
import { CompiledInputError } from './errors.js';

/** A static header can name a function for the first tool round of a fresh
 * session. The decoded history belongs to this request, even on shared keys.
 * Return a wire choice so the codec can seal it together with the rest of
 * the request, including native Messages controls.
 */
export function toolOnceChoice(request: CanonicalResponseRequest, dialect: string, name: string): unknown {
  if (dialect !== 'openai.chat-completions' && dialect !== 'openai.responses' && dialect !== 'anthropic.messages') return undefined;
  if (!request.tools?.length || (request.toolChoice != null && request.toolChoice !== 'auto')) return undefined;
  if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(name)) {
    throw new CompiledInputError('InvalidBody', 'x-tokedex-tool-once must name one function');
  }
  const { conversation } = request;
  const hasToolHistory = request.previousResponseId != null || typeof conversation === 'string' ||
    (conversation != null && 'id' in conversation) ||
    (Array.isArray(request.input) && request.input.some((item: InputItem) =>
      item.type === 'function_call' || item.type === 'function_call_output'));
  if (!hasToolHistory && !request.tools.some((tool) => tool.type === 'function' && tool.name === name)) {
    throw new CompiledInputError('InvalidBody', 'x-tokedex-tool-once must match a declared function');
  }
  switch (dialect) {
    case 'anthropic.messages':
      if (hasToolHistory) return { type: 'none' };
      return {
        type: 'tool', name,
        ...(request.parallelToolCalls == null ? {} : { disable_parallel_tool_use: !request.parallelToolCalls }),
      };
    case 'openai.chat-completions':
      return hasToolHistory ? 'none' : { type: 'function', function: { name } };
    case 'openai.responses':
      return hasToolHistory ? 'none' : { type: 'function', name };
  }
}
