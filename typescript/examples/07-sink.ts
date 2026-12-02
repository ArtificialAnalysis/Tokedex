import { chat, createRouter, LoggingSink } from '@tokedex/core';
import { openai } from '@tokedex/openai';

const apiKey = process.env.OPENAI_API_KEY ?? '';

// LoggingSink emits one JSON line per lifecycle event:
//   {"event":"request_start", ...}  →  {"event":"response", ...}
const router = createRouter({
  routes: [{ provider: openai({ apiKey }), model: 'gpt-6-luna' }],
  sinks: [LoggingSink()],
});

await chat(router, 'Reply with exactly the word "hello".');
