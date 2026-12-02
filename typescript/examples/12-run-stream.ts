import { createRouter, runStream } from '@tokedex/core';
import { openai } from '@tokedex/openai';
import * as z from 'zod';
import { getWeather } from './weather-run-setup.js';

const apiKey = process.env.OPENAI_API_KEY ?? '';
const router = createRouter({
  routes: [{ provider: openai({ apiKey }), model: 'gpt-6-luna' }],
});

const events = runStream(router, 'What is the weather in Tokyo?', {
  tools: [getWeather],
  // gpt-6-luna takes tools on Chat Completions only with reasoning effort "none".
  reasoning: { effort: 'none' },
  outputSchema: z.object({ city: z.string(), summary: z.string() }),
});

for await (const event of events) {
  if (event.type === 'model.delta' && event.phase === 'agent' && event.delta.text !== undefined) {
    process.stdout.write(event.delta.text);
  }
  if (event.type === 'tool.completed') {
    console.log(`\n${event.toolCall.name} -> ${String(event.result)}`);
  }
  if (event.type === 'run.completed') {
    if (event.result.terminationReason === 'completed') {
      console.log(`\nValidated output: ${event.result.output.summary}`);
    } else {
      console.log('\nThe run exhausted its step budget before finalization.');
    }
  }
  if (event.type === 'run.failed' || event.type === 'run.cancelled') {
    throw new Error(event.error.message);
  }
}
