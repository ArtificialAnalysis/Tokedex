import { MODELS } from './models.js';

const baseUrl = process.env.TOKEDEX_GATEWAY_BASE_URL ?? 'http://localhost:3000/api/ai';
const masterKey = process.env.TOKEDEX_MASTER_KEY ?? '';
const model = process.env.TOKEDEX_GATEWAY_MODEL ?? MODELS.router;

if (masterKey === '') {
  throw new Error('Set TOKEDEX_MASTER_KEY to the same value used by the embedded Next.js gateway route.');
}

const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/responses`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${masterKey}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    model,
    input: 'Reply with exactly the word hello.',
  }),
});

const body = await res.text();
console.log(res.status, body);
