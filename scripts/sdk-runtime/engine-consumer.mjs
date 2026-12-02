import { anthropic } from '../../typescript/packages/providers/anthropic/dist/index.js';
import { google } from '../../typescript/packages/providers/google/dist/index.js';
import { openai } from '../../typescript/packages/providers/openai/dist/index.js';
import { openAiCompatible, xai } from '../../typescript/packages/providers/openai-compatible/dist/index.js';
import { chat, createRouter, respond, stream, streamResponse } from '../../typescript/packages/core/dist/index.js';
import { createEngineClient } from './engine-client.mjs';
import { createScenarioConsumer } from './consumer-runner.mjs';

function coreRouter(configuration, fetch) {
  const spec = configuration.coreProvider;
  const apiKey = configuration.credentials?.[spec.credential];
  const common = { apiKey, fetch, ...(spec.headers === undefined ? {} : { headers: spec.headers }), ...(spec.inputModalities === undefined ? {} : { inputModalities: spec.inputModalities }), ...(spec.capabilities === undefined ? {} : { capabilities: spec.capabilities }) };
  let provider;
  if (spec.factory === 'openai-compatible') provider = openAiCompatible({ ...common, baseUrl: spec.origin, name: spec.providerId });
  else if (spec.providerId === 'openai') provider = openai({ ...common, baseUrl: spec.origin, api: spec.dialect === 'openai.chat-completions' ? 'chat_completions' : 'responses' });
  else if (spec.providerId === 'anthropic') provider = anthropic({ ...common, baseUrl: spec.origin });
  else if (spec.providerId === 'google') provider = google(common);
  else if (spec.providerId === 'xai') provider = xai({ ...common, api: spec.dialect === 'openai.responses' ? 'responses' : 'chat_completions' });
  else provider = openAiCompatible({ ...common, baseUrl: spec.origin, name: spec.providerId, reviewedHost: spec.providerId });
  return createRouter({ routes: [{ provider, model: spec.model }], ...(spec.retries === undefined ? {} : { retries: spec.retries }) });
}

/** Canonical engine/provider proof; never constructs the public SDK. */
export function createConsumer(configuration) {
  return createScenarioConsumer(configuration, (options) => {
    if (configuration.coreProvider !== undefined) {
      const core = coreRouter(configuration, options.fetch);
      return async (operation, value, call) => {
        if (operation === 'responses.create') return respond(core, value, call);
        if (operation === 'responses.stream') return Array.fromAsync(streamResponse(core, value, call));
        if (operation === 'chat.create') return chat(core, value, call);
        if (operation === 'chat.stream') return Array.fromAsync(stream(core, value, call));
        throw new Error(`unsupported internal provider operation ${operation}`);
      };
    }
    const client = createEngineClient(options);
    return async (operation, value, call) => {
      if (operation === 'responses.create') return client.respond(value, call);
      if (operation === 'responses.stream') return Array.fromAsync(client.streamResponse(value, call));
      if (operation === 'chat.create') return client.chat(value, call);
      if (operation === 'chat.stream') return Array.fromAsync(client.streamChat(value, call));
      throw new Error(`unsupported internal engine operation ${operation}`);
    };
  });
}
