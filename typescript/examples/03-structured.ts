import { structured, createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import * as z from 'zod';

const apiKey = process.env.OPENAI_API_KEY ?? '';

const router = createRouter({
  routes: [{ provider: openai({ apiKey }), model: 'gpt-6-luna' }],
});

const schema = z.object({
  capital: z.string(),
  population: z.number(),
  countryCode: z.string().length(2),
});

const { parsed } = await structured(
  router,
  'What is the capital of France? Include population and ISO 3166-1 alpha-2 country code.',
  { schema }
);

console.log(parsed);
