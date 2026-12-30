/** What becomes of an answer that doesn't go back as it came, where, and why that is right. */
export interface ReplayedAnswerDecision { readonly api: string; readonly kinds: readonly string[]; readonly what: string; readonly where: string; readonly why: string }

const CHANGED = 'changed, and the caller is told';
const LEFT_OUT = `${CHANGED}, or refused under strict`;
const items = (...types: readonly string[]): readonly string[] => types.map((type) => `an item: ${type}`);

/** Decisions. An answer that is missing from both lists goes back as the provider sent it. */
const DECIDED: readonly ReplayedAnswerDecision[] = [
  { api: 'anthropic.messages', kinds: ['a web search'], what: `${CHANGED}, or whole under strict`, where: 'anthropic alone',
    why: 'The call, its result and the text go back as they came. A translated citation has no room for the encrypted index of Claude\'s own, so the text goes back without it. Strict asks for Claude\'s own search, and keeps it.' },
  { api: 'openai.chat-completions', kinds: ['a cited page'], what: 'changed', where: 'every host; every client alone',
    why: 'Chat has citations in an answer and no field for them in a request. The text goes back whole.' },
  { api: 'openai.chat-completions', kinds: ['a refusal'], what: LEFT_OUT, where: 'mistral; mistral alone', why: 'Mistral has no refusal field, so the refusal goes back as text.' },
  { api: 'cohere.chat', kinds: ['reasoning and a tool call'], what: 'changed', where: 'cohere', why: 'This model takes no thinking block, so its reasoning goes back as the tool plan, which is where it keeps it.' },
  { api: 'anthropic.messages', kinds: ['signed reasoning, text and a tool call'], what: LEFT_OUT, where: 'togetherai', why: 'The catalogue records that this model signs no reasoning, so a signature isn\'t one it made.' },
  { api: 'anthropic.messages', kinds: ['reasoning only the provider can read'], what: LEFT_OUT, where: 'every host but anthropic, amazon-bedrock, azure, meta, minimax', why: 'The catalogue records that these hosts seal no reasoning, so a sealed block isn\'t one they made.' },
  { api: 'anthropic.messages', kinds: ['reasoning only the provider can read'], what: 'never reaches the caller', where: 'minimax', why: 'MiniMax documents that it returns no sealed block.' },
  { api: 'bedrock.converse', kinds: ['signed reasoning and a tool call', 'reasoning only the provider can read'], what: LEFT_OUT, where: 'amazon-bedrock', why: 'The catalogue records that this model signs and seals no reasoning.' },
  { api: 'openai.responses', kinds: ['sealed reasoning, text and a tool call'], what: LEFT_OUT, where: 'wafer, upstage', why: 'The catalogue records that these hosts read no sealed reasoning back.' },
  { api: 'openai.responses', kinds: ['sealed reasoning, text and a tool call', ...items('custom_tool_call')], what: 'changed', where: 'xai; xai alone',
    why: 'xAI returns sealed reasoning nobody asked for and calls to tools of its own. Every caller is told that they are kept back.' },
  { api: 'openai.responses', kinds: ['a function call and a custom call'], what: 'changed', where: 'xai alone', why: 'A custom call from xAI is one of its own tools, which the caller is never given.' },
  { api: 'openai.responses', kinds: ['a function call and a custom call'], what: CHANGED, where: 'every host but openai, azure', why: 'These hosts are sent a custom tool as a function, so its call goes back as a function\'s. A custom call from xAI is one of its own tools, which the caller is never given.' },
  { api: 'openai.responses', kinds: items('compaction', 'context_compaction'), what: 'changed', where: 'every host but xai; openai alone', why: 'OpenAI takes both back as a compaction item, with the sealed state unchanged.' },
  { api: 'openai.responses', kinds: items('compaction', 'context_compaction'), what: LEFT_OUT, where: 'xai; xai alone', why: 'Only OpenAI can read its sealed state.' },
  { api: 'openai.responses', kinds: items('function_call', 'web_search_call'), what: LEFT_OUT, where: 'every host but openai, azure; xai alone', why: 'Only OpenAI has a tool namespace, a caller for a call, and a search in a conversation. The call or search goes back as text, or without its caller.' },
  { api: 'openai.responses', kinds: items('custom_tool_call'), what: LEFT_OUT, where: 'amazon-bedrock, wafer, upstage', why: 'These hosts have no tool namespace, so the call goes back as text.' },
  { api: 'openai.responses', kinds: ['a web search'], what: CHANGED, where: 'xai; xai alone', why: 'xAI documents no form for a past search in a request. What was searched goes back as text.' },
];

/** Answers that could go back closer to how they came. Each waits for a decision or for evidence, and is not fixed yet. */
const NOT_FIXED: readonly ReplayedAnswerDecision[] = [
  { api: 'anthropic.messages', kinds: ['a web search', 'a failed web search'], what: CHANGED, where: 'anthropic, azure, alibaba, minimax',
    why: 'The router keeps Claude\'s own call and result, and sends them back only beside signed reasoning. Without it, the search goes back as text.' },
  { api: 'openai.responses', what: 'refused', where: 'every host; xai alone', kinds: items('additional_tools', 'apply_patch_call', 'apply_patch_call_output', 'computer_call', 'computer_call_output', 'file_search_call', 'image_generation_call',
    'local_shell_call', 'local_shell_call_output', 'mcp_approval_request', 'mcp_approval_response', 'mcp_call', 'mcp_list_tools', 'program', 'program_output', 'shell_call', 'shell_call_output'),
  why: 'The router offers none of these tools, so an answer holds one only when OpenAI\'s own client asked for it. None has a reviewed form as text.' },
  { api: 'openai.responses', what: 'refused', where: 'every host but openai; xai alone', kinds: items('code_interpreter_call'), why: 'Only OpenAI runs this tool, and its call has no reviewed form as text.' },
  { api: 'openai.responses', what: 'refused', where: 'every host but openai, azure; xai alone', kinds: items('tool_search_call', 'tool_search_output'), why: 'Only OpenAI runs this tool, and its call has no reviewed form as text.' },
];

export const REPLAYED_ANSWER_DECISIONS = [...DECIDED, ...NOT_FIXED];
