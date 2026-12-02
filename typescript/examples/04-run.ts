import { createRouter, run } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import * as z from 'zod';
import { getWeather } from './weather-run-setup.js';

const apiKey = process.env.OPENAI_API_KEY ?? '';

const router = createRouter({
  routes: [{ provider: openai({ apiKey }), model: 'gpt-6-luna' }],
});

const result = await run(router, 'What is the weather in Tokyo? Answer in one sentence.', {
  tools: [getWeather],
  // gpt-6-luna takes tools on Chat Completions only with reasoning effort "none".
  reasoning: { effort: 'none' },
  // Unlike structured(), run() can execute tools first and then use a
  // dedicated, tool-free final step to validate the finished answer.
  outputSchema: z.object({ city: z.string(), summary: z.string() }),
});

if (result.terminationReason === 'completed') {
  console.log(result.output.summary);
} else {
  console.log(`No validated output within the step budget. Candidate: ${result.finalResponse.text}`);
}
console.log(`steps=${result.steps.length} termination=${result.terminationReason}`);
