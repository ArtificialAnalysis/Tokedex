import { createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import { streamText } from '@tokedex/stream-utils';

const apiKey = process.env.OPENAI_API_KEY ?? '';

const router = createRouter({
  routes: [{ provider: openai({ apiKey }), model: 'gpt-6-luna' }],
});

for await (const chunk of streamText(router, 'Count from one to ten, comma-separated.')) {
  process.stdout.write(chunk);
}
process.stdout.write('\n');
