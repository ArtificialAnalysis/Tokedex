import { chat, createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';

const apiKey = process.env.OPENAI_API_KEY ?? '';

const router = createRouter({
  routes: [{ provider: openai({ apiKey }), model: 'gpt-6-luna' }],
});

const response = await chat(router, 'Reply with exactly the word "hello".');

console.log(response.text);
