import { chat, createRouter, emptyResponsePatch } from '@tokedex/core';
import { openai } from '@tokedex/openai';

const apiKey = process.env.OPENAI_API_KEY ?? '';

const router = createRouter({
  routes: [{ provider: openai({ apiKey }), model: 'gpt-6-luna' }],
  hooks: {
    onPreSubmit: [
      // emptyResponsePatch() rewrites whitespace-only content; no-op on
      // this prompt — included to show hook composition.
      emptyResponsePatch(),
      (req) => {
        console.log(`[hook] submitting model=${req.model}, messages=${req.messages.length}`);
        return req;
      },
    ],
  },
});

const response = await chat(router, 'Reply with exactly the word "hello".');

console.log(response.text);
