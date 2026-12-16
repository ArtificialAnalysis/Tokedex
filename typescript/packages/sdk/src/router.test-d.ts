import * as z from 'zod';
import { type ResponseObject, Router, runTools, streamTools } from './index.js';

declare const router: Router;

// @ts-expect-error canonical requests are private engine inputs
void router.canonical;
// @ts-expect-error Chat is a namespace, not a second generation dialect
void router.chat.create({ model: 'fixture', messages: [] });

const outputSchema = z.object({ answer: z.string() });
void router.responses.parse({ model: 'fixture', input: 'hello', textFormat: outputSchema }).then((response) => {
  response.outputParsed?.answer satisfies string | undefined;
  response.output satisfies ResponseObject['output'];
});
// @ts-expect-error parse owns the native format
void router.responses.parse({ model: 'fixture', textFormat: outputSchema, text: { format: { type: 'text' } } });
// @ts-expect-error parse consumes a buffered Responses result
void router.responses.parse({ model: 'fixture', stream: true, textFormat: outputSchema });
void runTools(router, 'hello', { model: 'm1', tools: [], outputSchema }).then((result) => {
  if (result.terminationReason === 'completed') result.output.answer satisfies string;
  else {
    // @ts-expect-error max-steps results deliberately do not expose output
    void result.output;
  }
});
void runTools(router, { model: 'm1', messages: [{ role: 'user', content: 'hello' }], tools: [] });
void (async () => {
  for await (const event of streamTools(router, 'hello', { model: 'm1', tools: [], outputSchema })) {
    if (event.type === 'run.completed' && event.result.terminationReason === 'completed') {
      event.result.output.answer satisfies string;
    }
  }
})();

// @ts-expect-error structured model must not explicitly be undefined
void router.responses.parse({ model: undefined, textFormat: outputSchema });
// @ts-expect-error run model must not explicitly be undefined
void runTools(router, 'hello', { model: undefined, tools: [] });
// @ts-expect-error run stream model must not explicitly be undefined
void streamTools(router, 'hello', { model: undefined, tools: [] });

void new Router({
  credentials: (name) => (name === 'FIXTURE_KEY' ? 'k' : undefined),
  customModels: [{ model: 'local-chat', baseUrl: 'http://localhost:11434', protocol: 'openai.chat-completions', apiKey: () => 'k', listed: false }],
  continuation: { ttlMs: 60_000 },
});
void new Router().models.list().then((rows) => rows[0]?.client_dialect_id satisfies string | undefined);
// @ts-expect-error routes are gone: the Router serves the compiled catalogue and custom models
void new Router({ routes: [] });
// @ts-expect-error a custom model names its server
void new Router({ customModels: [{ model: 'local-chat' }] });
void new Router({ customModels: [{ model: 'local-messages', baseUrl: 'https://fixture.invalid', protocol: 'anthropic.messages', messages: { apiVersion: '2023-06-01', maxOutputTokens: 128 } }] });
// @ts-expect-error Messages endpoints require explicit version and output limit
void new Router({ customModels: [{ model: 'local-messages', baseUrl: 'https://fixture.invalid', protocol: 'anthropic.messages' }] });
// @ts-expect-error Messages configuration cannot be attached to another protocol
void new Router({ customModels: [{ model: 'local-chat', baseUrl: 'https://fixture.invalid', protocol: 'openai.chat-completions', messages: { apiVersion: '2023-06-01', maxOutputTokens: 128 } }] });

void router.responses.create({ model: 'fixture-native', input: 'hello', max_output_tokens: 64 }).then((response) => {
  response.created_at satisfies number;
  response.output satisfies readonly { readonly type?: string }[];
});
void router.responses.create({ model: 'fixture-native', input: [{ role: 'user' }, { role: 'user', content: null }] }).then((response) => {
  for (const item of response.output) {
    if (item.type === 'message') item.content satisfies readonly { readonly type: string }[];
  }
});
// @ts-expect-error only absent or null content defaults to an empty list
void router.responses.create({ model: 'fixture-native', input: [{ role: 'user', content: false }] });
void router.responses.create({ model: 'fixture-native', input: 'hello', stream: true }).then(async (events) => {
  for await (const event of events) {
    if (event.type === 'response.output_text.delta') event.delta satisfies string;
    if (event.type === 'response.completed') event.response.id satisfies string;
  }
});
void router.messages.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], max_tokens: 64 }).then((message) => {
  message.usage.input_tokens satisfies number;
  for (const block of message.content) {
    if (block.type === 'text') block.text satisfies string;
    if (block.type === 'tool_use') block.input satisfies Readonly<Record<string, unknown>>;
  }
});
void router.messages.create({
  model: 'fixture-native', max_tokens: 2048, top_k: 40,
  messages: [{ role: 'system', content: 'instruction', output_config: { effort: 'xhigh' } }, {
    role: 'user', content: [{ type: 'document', source: { type: 'content', content: [
      { type: 'text', text: 'document' }, { type: 'image', source: { type: 'url', url: 'https://fixture.invalid/image.png' } },
    ] }, title: null, context: null, citations: {} }],
  }],
  output_config: { effort: 'xhigh' },
  fallbacks: [{ model: 'fixture-fallback', thinking: { type: 'enabled', budget_tokens: 1024, display: 'updates', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
    output_config: { task_budget: { type: 'tokens', total: 2048, remaining: null } } }],
});
void router.messages.create({ model: 'fixture-native', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }], fallback_credit_token: { token: 'fixture-credit', mode: 'strict' } });
void router.messages.create({ model: 'fixture-native', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }], task_type: 'general', tool_choice: { type: 'none', disable_parallel_tool_use: false } });
void router.responses.create({ model: 'fixture-native', input: 'hello', task_type: 'general' });
void router.chat.completions.create({ model: 'fixture-native', messages: [], task_type: 'general' });
// @ts-expect-error no other task routing is installed
void router.responses.create({ model: 'fixture-native', input: 'hello', task_type: 'specialized' });
// @ts-expect-error per-message effort has a closed spelling set
void router.messages.create({ model: 'fixture-native', max_tokens: 64, messages: [{ role: 'system', content: 'hello', output_config: { effort: 'maximum' } }] });
// @ts-expect-error richer fallback thinking is not the top-level gateway grammar
void router.messages.create({ model: 'fixture-native', max_tokens: 64, messages: [{ role: 'user', content: 'hello' }], thinking: { type: 'between_tools' } });
void router.chat.completions.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], stream: true }).then(async (events) => {
  for await (const event of events) event.choices[0]?.delta.content satisfies string | null | undefined;
});
// @ts-expect-error native Responses uses wire field names
void router.responses.create({ model: 'fixture-native', input: 'hello', maxOutputTokens: 64 });
void router.messages.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }] });
// @ts-expect-error omitting the maximum uses its default, but null is not a token limit
void router.messages.create({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }], max_tokens: null });
// @ts-expect-error Messages has no developer role
void router.messages.create({ model: 'fixture-native', messages: [{ role: 'developer', content: 'hello' }], max_tokens: 64 });
// @ts-expect-error native Messages uses wire field names
void router.messages.create({ model: 'fixture-native', messages: [], max_tokens: 64, maxOutputTokens: 64 });
// @ts-expect-error native Chat tool results need their call identity
void router.chat.completions.create({ model: 'fixture-native', messages: [{ role: 'tool', content: 'result' }] });

void router.messages.countTokens({ model: 'fixture-native', messages: [{ role: 'user', content: 'hello' }] }).then((count) => {
  count.input_tokens satisfies number;
  count.estimated satisfies boolean;
  count.fidelity?.degradations[0]?.reasoning?.requested.budgetTokens satisfies number | undefined;
});
void router.messages.countTokens({ model: 'fixture-native', messages: [], mcp_servers: [{ type: 'url', name: 'fixture', url: 'https://mcp.invalid', authorization_token: 'obvious-placeholder' }] });
// @ts-expect-error native secret fields accept strings, never internal reference objects
void router.messages.create({ model: 'fixture-native', messages: [], max_tokens: 64, mcp_servers: [{ type: 'url', name: 'fixture', url: 'https://mcp.invalid', authorization_token: { kind: 'secret_ref', id: 'fixture' } }] });
// @ts-expect-error canonical secret resolvers are not public call options
void router.responses.create({ model: 'fixture-native', input: 'hello' }, { secrets: { resolve: () => 'fixture' } });

void new Router({ baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key' });
// @ts-expect-error gateway connections require their own credential
void new Router({ baseUrl: 'https://gateway.invalid' });
// @ts-expect-error custom provider endpoints belong to embedded configuration
void new Router({ baseUrl: 'https://gateway.invalid', apiKey: 'fixture-key', customModels: [] });
// @ts-expect-error helpers accept a reviewed native client dialect
void runTools(router, 'Hi', { model: 'fixture', tools: [], clientDialectId: 'invented' });
