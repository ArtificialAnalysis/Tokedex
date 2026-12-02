import { Router } from 'tokedex';

import { MODELS } from './models.js';

const router = new Router();
const model = process.env.TOKEDEX_MODEL ?? MODELS.openai;

// These resources accept and return the gateway's native wire shapes.
const response = await router.responses.create({ model, input: 'Say hello.' });
for (const item of response.output) {
  if (item.type !== 'message') continue;
  for (const part of item.content) if (part.type === 'output_text') console.log(part.text);
}

const completion = await router.chat.completions.create({
  model, messages: [{ role: 'user', content: 'Say hello.' }],
});
console.log(completion.choices[0]?.message.content);

const message = await router.messages.create({
  model, messages: [{ role: 'user', content: 'Say hello.' }],
});
for (const block of message.content) if (block.type === 'text') console.log(block.text);

const stream = await router.responses.create({ model, input: 'Say hello.', stream: true });
for await (const event of stream) {
  if (event.type === 'response.output_text.delta') process.stdout.write(event.delta);
}
process.stdout.write('\n');

const count = await router.messages.countTokens({ model, messages: [{ role: 'user', content: 'Say hello.' }] });
console.log(count.input_tokens, count.estimated);
