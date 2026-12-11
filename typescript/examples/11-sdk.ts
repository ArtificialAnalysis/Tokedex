import { Router } from 'tokedex';
import * as z from 'zod';

import { MODELS } from './models.js';

// The Router serves the Tokedex catalogue in process. Provider keys come from
// the environment, by the names the catalogue gives them (OPENAI_API_KEY, …).
const router = new Router();

const response = await router.chat.completions.create({
  model: MODELS.router,
  messages: [{ role: 'user', content: 'Reply with exactly the word "hello".' }],
});
console.log(response.choices[0]?.message.content);

const schema = z.object({
  greeting: z.string(),
});

const { outputParsed } = await router.responses.parse({
  model: MODELS.openai, input: 'Return a JSON greeting for a new Tokedex user.', textFormat: schema,
});
console.log(outputParsed?.greeting);

// An OpenAI-compatible server (Ollama, LM Studio, vLLM) is served beside the
// catalogue as a custom model, under the id the call names.
const local = new Router({
  customModels: [{ model: 'local/llama', baseUrl: 'http://localhost:11434', upstreamModel: 'llama3.2', protocol: 'openai.chat-completions' }],
});
console.log((await local.models.list()).find(({ id }) => id === 'local/llama'));
