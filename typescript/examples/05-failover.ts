import { chat, consoleObserver, createRouter } from '@tokedex/core';
import { openai } from '@tokedex/openai';

const apiKey = process.env.OPENAI_API_KEY ?? '';

// Route A's bad key returns 401 (Authentication) — non-retryable, so the
// runner fails over to route B immediately. Deterministic by construction.
//
// Failover is silent by default (stdout stays clean). The consoleObserver
// line is the opt-in that makes the hop visible: one metadata line per
// lifecycle event on stderr — watch for the error on route A followed by
// a route-select on route B.
const router = createRouter({
  routes: [
    { provider: openai({ apiKey: 'sk-deliberately-invalid' }), model: 'gpt-6-luna' },
    { provider: openai({ apiKey }), model: 'gpt-6-luna' },
  ],
  observers: [consoleObserver()],
});

const response = await chat(router, 'Reply with exactly the word "hello".');

console.log(`text:     ${response.text}`);
console.log(`provider: ${response.provider}`);
