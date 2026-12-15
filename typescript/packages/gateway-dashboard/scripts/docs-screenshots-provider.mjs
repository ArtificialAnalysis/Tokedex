// The upstream the docs-screenshots suite serves in place of every provider
// (test/browser-gateway.mjs, for scripts/docs-screenshots.mjs), and the conversations
// docs-screenshots.mjs sends through the gateway. A prompt listed here gets
// its own reply and any other prompt a greeting. Usage follows the request's
// size, so traces, usage and spend differ from call to call.

/** The upstream wires `docsScreenshotsProvider` answers. */
export const ANSWERED_WIRES = ['openai.chat-completions', 'openai.responses', 'anthropic.messages', 'google.generate-content'];

/** The prompt the Playground screenshot sends, and its reply. */
export const PLAYGROUND_TURN = [
  'Explain what a language model gateway does in one sentence.',
  'A language model gateway gives your applications one API for model providers and manages keys, routing, limits and costs.',
];

/**
 * What each seeded key's application sends: a system prompt, the context it
 * attaches (its heading, its size range in characters and the lines it is made
 * of), and its prompts with their replies.
 */
export const APPLICATIONS = {
  checkout: {
    system: 'You are the order assistant inside an outdoor-gear shop\'s checkout. Answer in one or two sentences, in the customer\'s language. Use only the catalogue and policy excerpts provided. Never promise a delivery date the carrier has not confirmed.',
    context: { heading: 'Catalogue and policy excerpts', chars: [5000, 14000] },
    pool: [
      'Standard delivery takes two to four working days within the EU and is free for orders over 80 EUR.',
      'Express delivery is available for parcels up to 30 kg and must be ordered before 14:00 local time.',
      'Unworn items can be returned within 30 days; the return label is in the confirmation email.',
      'Tents, stoves and sleeping bags carry a three-year warranty against manufacturing defects.',
      'Gift orders ship without prices on the packing slip and can include a message of up to 200 characters.',
      'Footwear sizes follow EU sizing; half sizes are available for trail and approach shoes.',
      'Gas canisters and fuel bottles ship by road only and cannot be sent to island addresses.',
      'A cart is held for 45 minutes once checkout starts; stock is released if payment does not complete.',
    ],
    turns: [
      ['Summarise this cart for the confirmation email: 2 x trail running shoes (EU 42), 1 x merino base layer (M), shipping to Lyon, France.', 'Your order has two pairs of trail running shoes (EU 42) and one merino base layer (M), shipping to Lyon, France.'],
      ['Rewrite this error for a customer: PAYMENT_DECLINED_INSUFFICIENT_FUNDS', 'Your bank declined the payment. Please try another card or contact your bank, then place the order again.'],
      ['Is express delivery available for a 32 kg parcel to Norway?', 'No. Express delivery is limited to 30 kg, so a 32 kg parcel to Norway ships by standard delivery.'],
      ['Suggest one accessory to offer with a two-person ultralight tent, in under 20 words.', 'Add a footprint groundsheet: it protects the tent floor and packs down smaller than a water bottle.'],
      ['Classify this delivery note as gift, business or personal: "Leave it with the concierge, it is a surprise for my sister."', 'gift'],
      ['Extract the postcode from: 14 rue des Capucins, 69001 Lyon', '69001'],
      ['Translate for the order status page, in German: "Your order has shipped."', 'Ihre Bestellung wurde versandt.'],
      ['A customer asks whether they can return a stove they used once. Answer in one sentence.', 'Returns are for unused items, so a used stove cannot be returned, but its three-year warranty still covers manufacturing defects.'],
      ['Write a subject line of at most 12 words for an abandoned-cart reminder about hiking boots.', 'Your hiking boots are still in your cart, held until tonight.'],
      ['Can a gas canister be delivered to an address on Corsica?', 'No. Gas canisters ship by road only and cannot be sent to island addresses, Corsica included.'],
    ],
  },
  support: {
    system: 'You are the support assistant for a project-tracking app. Be concise and friendly. Answer from the help-centre articles provided. If the articles do not cover the question, say so and offer to hand over to a person.',
    context: { heading: 'Help-centre articles', chars: [12000, 36000] },
    pool: [
      'To reset a password, open Settings, choose Security, then Reset password; the emailed link works for 30 minutes.',
      'Boards export to CSV from the board menu; the file contains every column that is visible when the export starts.',
      'Single sign-on is included in the Business and Enterprise plans and is set up by a workspace owner.',
      'Invoices use the company name saved under Billing; changing it updates future invoices, not past ones.',
      'Guests can comment on tasks they are invited to but cannot create boards or see other projects.',
      'The mobile app keeps a session for 30 days and asks for the passcode again after a device restart.',
      'Automations run in the order they are listed, and a failed step stops the steps after it.',
      'Deleted tasks stay in the bin for 14 days and can be restored by anyone who could edit them.',
      'The timeline view needs a start date and a due date on a task before it draws a bar for it.',
    ],
    turns: [
      ['How do I reset my password?', 'Open Settings, choose Security, then Reset password. We will email you a link that works for 30 minutes.'],
      ['Can I export my tasks to CSV?', 'Yes. Open the board menu and choose Export to CSV. The file has every column you can see when you start the export.'],
      ['Which plan includes single sign-on?', 'Single sign-on comes with the Business and Enterprise plans. A workspace owner sets it up under Settings.'],
      ['My invoice shows the wrong company name. What should I do?', 'Update the company name under Billing. Future invoices will use it; for a corrected past invoice I can hand you over to our billing team.'],
      ['Summarise this ticket in one line: the mobile app logs the customer out every time they switch networks, since the 4.2 update.', 'Mobile app signs the customer out on every network change since version 4.2.'],
      ['I deleted a task by mistake yesterday. Is it gone?', 'No. Deleted tasks stay in the bin for 14 days. Open the bin from the board menu and choose Restore.'],
      ['Why is my task missing from the timeline view?', 'The timeline only draws tasks that have both a start date and a due date. Add the missing date and the bar appears.'],
      ['Draft a two-sentence apology for a 40-minute outage yesterday afternoon.', 'We are sorry for yesterday afternoon\'s outage, which left boards unavailable for about 40 minutes. The cause is fixed, and we are adding monitoring so we catch it sooner next time.'],
      ['Tag this message with up to three labels: "The timeline view is blank on Safari."', 'bug, timeline, safari'],
      ['Can a guest create a new board?', 'No. Guests can comment on the tasks they are invited to, but only members can create boards.'],
    ],
  },
  coding: {
    system: 'You are a coding assistant working in the user\'s repository. Prefer small, reviewable changes. Read the open files before you answer, follow the conventions you find there, and say which file a suggestion belongs in.',
    context: { heading: 'Open files', chars: [90000, 260000] },
    pool: [
      'export function formatCurrency(amount: number, currency: string): string {',
      '  return new Intl.NumberFormat(\'en\', { style: \'currency\', currency }).format(amount);',
      '}',
      'export async function loadOrders(client: ApiClient, since: Date): Promise<readonly Order[]> {',
      '  const page = await client.get(\'/orders\', { since: since.toISOString(), limit: 200 });',
      '  return page.items.map(parseOrder);',
      '}',
      'const retryable = new Set([408, 429, 500, 502, 503, 504]);',
      'for (const order of orders) totals.set(order.customerId, (totals.get(order.customerId) ?? 0) + order.total);',
      'if (!response.ok) throw new RequestError(response.status, await response.text());',
      'export const DEFAULT_PAGE_SIZE = 50;',
    ],
    turns: [
      ['Explain what this regular expression matches: ^\\d{4}-\\d{2}-\\d{2}$', 'An ISO-style date: four digits, a hyphen, two digits, a hyphen and two digits, such as 2026-03-14. It checks the shape only, not whether the date exists.'],
      ['Suggest a commit message for: renamed UserCard to MemberCard and updated its imports.', 'refactor(members): rename UserCard to MemberCard'],
      ['Why would Postgres ignore my index on created_at for a query that selects the last 30 days?', 'When the range covers a large share of the table, the planner expects a sequential scan to be cheaper than many index lookups. Check the estimate with EXPLAIN ANALYZE, and run ANALYZE if the row counts look stale.'],
      ['loadOrders fetches one page only. What is the smallest change that reads them all?', 'In orders.ts, loop while the page returns a next cursor: pass it as `cursor` on the following request and append each page\'s items before mapping them with parseOrder.'],
      ['Write a one-line TypeScript type for a function that takes a string and returns a promise of a number.', 'type Parse = (input: string) => Promise<number>;'],
      ['Is it safe to retry a POST that timed out?', 'Only if the request is idempotent. Send an idempotency key with the POST so the server can recognise the retry and return the first result instead of acting twice.'],
      ['Name three test cases for formatCurrency.', 'A whole amount (12 EUR), an amount that needs rounding (0.005 USD), and a currency without minor units (1500 JPY).'],
      ['What does a 429 response mean and how should the client react?', 'The server is rate limiting you. Wait for the time in the Retry-After header when it is present, otherwise back off exponentially with jitter, then retry.'],
    ],
  },
};

const REPLIES = new Map([PLAYGROUND_TURN, ...Object.values(APPLICATIONS).flatMap((application) => application.turns)]);

/** The context an application attaches to its `index`th call: its lines, repeated to a size the index picks from its range. */
export function contextOf(application, index) {
  const { heading, chars: [least, most] } = application.context;
  const length = least + (((index * 7919) % 97) / 96) * (most - least);
  const lines = [];
  for (let size = 0, line = index; size < length; line += 1) {
    lines.push(application.pool[line % application.pool.length]);
    size += lines.at(-1).length + 1;
  }
  return `${heading}:\n${lines.join('\n')}`;
}

/** The text of a message on any of the supported wires: a string, or parts that may hold text. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
}

/** About four characters to a token, as English prose and code average. */
function tokens(text) {
  return Math.max(1, Math.ceil(text.length / 4));
}

/** The reply to a request's last user message, and the usage a request of its size reports. */
function answer(body) {
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
  const messages = (body.messages ?? body.contents ?? input ?? []).map((message) => ({ role: message.role, text: textOf(message.content ?? message.parts) }));
  const prompt = messages.findLast((message) => message.role === 'user')?.text.trim();
  const reply = REPLIES.get(prompt) ?? 'Hello! How can I help you today?';
  const read = [textOf(body.system ?? body.instructions ?? body.systemInstruction?.parts), ...messages.map((message) => message.text)];
  return { reply, input: read.reduce((sum, text) => sum + tokens(text) + 4, 0), output: tokens(reply) };
}

/** As long as a model takes: a wait for the first token that grows with the prompt, then the reply's tokens. */
function generationMs({ input, output }) {
  return Math.min(4000, 180 + input / 60 + output * 14);
}

let answered = 0;
function responseId(prefix) {
  answered += 1;
  return `${prefix}${(Date.now() * 1000 + answered).toString(36)}`;
}

/**
 * Answers a Chat Completions call, streamed or whole, and an OpenAI Responses, Anthropic
 * Messages or Google generateContent call, whole. Any other upstream request
 * is an error, so nothing reaches a real provider.
 */
export async function docsScreenshotsProvider(input, init) {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : await new Response(init?.body).text());
  const turn = answer(body);
  await new Promise((resolve) => setTimeout(resolve, generationMs(turn)));
  if (url.endsWith('/chat/completions')) {
    const base = { id: responseId('chatcmpl-'), created: Math.floor(Date.now() / 1000), model: body.model };
    const usage = { prompt_tokens: turn.input, completion_tokens: turn.output, total_tokens: turn.input + turn.output };
    if (body.stream !== true) {
      return Response.json({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: turn.reply }, finish_reason: 'stop' }], usage });
    }
    const frames = [
      { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: turn.reply }, finish_reason: null }] },
      { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage },
    ];
    return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  }
  if (new URL(url).pathname.endsWith('/responses') && body.stream !== true) {
    return Response.json({
      id: responseId('resp_'), object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model, status: 'completed',
      output: [{ id: responseId('msg_'), type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: turn.reply, annotations: [] }] }],
      usage: { input_tokens: turn.input, output_tokens: turn.output, total_tokens: turn.input + turn.output,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
    });
  }
  if (url.endsWith('/messages') && body.stream !== true) {
    return Response.json({
      id: responseId('msg_'), type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text: turn.reply }], stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: turn.input, output_tokens: turn.output },
    });
  }
  const google = /\/models\/([^/:]+):generateContent$/.exec(url);
  if (google !== null) {
    return Response.json({
      candidates: [{ content: { role: 'model', parts: [{ text: turn.reply }] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: turn.input, candidatesTokenCount: turn.output, totalTokenCount: turn.input + turn.output },
      modelVersion: decodeURIComponent(google[1]), responseId: responseId(''),
    });
  }
  throw new Error(`unexpected upstream ${url}`);
}
