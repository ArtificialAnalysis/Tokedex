import { z } from '../../typescript/node_modules/zod/index.js';
import { Router, runTools, streamTools } from 'tokedex';
import { isInvokedAsMain } from '../../typescript/scripts/invoked-as-main.mjs';
import { createScenarioConsumer } from './consumer-runner.mjs';
export { dispatch } from './consumer-runner.mjs';

/** Public SDK resources with injected transport and observation. */
export function createConsumer(configuration) {
  return createScenarioConsumer(configuration, (options) => {
    // The command keeps constructor defaults separate from the call options.
    const { providerOrder: _callOrder, providers: _callProviders, routerProviders, ...routerOptions } = options;
    const router = new Router(options.gateway ?? {
      ...routerOptions,
      ...(options.routingTimeMs === undefined ? {} : { now: () => options.routingTimeMs }),
      ...(routerProviders === undefined ? {} : { providers: routerProviders }),
    });
    return async (operation, value, call, lookup) => {
      switch (operation) {
        case 'batches.create': return router.batches.create(value, call);
        case 'batches.retrieve': return router.batches.retrieve(value.id, call);
        case 'batches.cancel': return router.batches.cancel(value.id, call);
        case 'batches.results': {
          const result = await router.batches.results(value.id, { ...call, file: value.file });
          if (result.kind !== 'file') return result;
          const { response } = result;
          return { kind: 'file', body: await response.text(), status: response.status,
            contentType: response.headers.get('content-type'), cacheControl: response.headers.get('cache-control'),
            headerNames: [...response.headers.keys()].sort() };
        }
        case 'native.responses.create': return router.responses.create(value, call);
        case 'native.responses.stream': return Array.fromAsync(router.responses.stream(value, call));
        case 'native.messages.create': return router.messages.create(value, call);
        case 'native.messages.stream': return Array.fromAsync(router.messages.stream(value, call));
        case 'native.messages.count_tokens': return router.messages.countTokens(value, call);
        case 'native.chat.completions.create': return router.chat.completions.create(value, call);
        case 'native.chat.completions.stream': return Array.fromAsync(router.chat.completions.stream(value, call));
        case 'native.responses.parse': {
          const { outputParsed, ...response } = await router.responses.parse({
            ...value, textFormat: z.object({ ready: z.boolean() }),
          }, call);
          return { response, output_parsed: outputParsed };
        }
        case 'tools.run': return runTools(router, value.prompt, {model:value.model,clientDialectId:value.clientDialectId,tools:[lookup()],maxSteps:value.maxSteps ?? 3,maxOutputTokens:value.maxOutputTokens,...(value.seed === undefined ? {} : {seed:value.seed}),...(value.streamOptions === undefined ? {} : {streamOptions:value.streamOptions}),...(value.finalSchema ? {outputSchema:z.object({ready:z.boolean()})} : {})}, call);
        case 'tools.stream': return Array.fromAsync(streamTools(router, value.prompt, {model:value.model,clientDialectId:value.clientDialectId,tools:[lookup()],maxSteps:value.maxSteps ?? 3,maxOutputTokens:value.maxOutputTokens,...(value.seed === undefined ? {} : {seed:value.seed}),...(value.streamOptions === undefined ? {} : {streamOptions:value.streamOptions}),...(value.finalSchema ? {outputSchema:z.object({ready:z.boolean()})} : {})}, call));
        case 'native.generate_content.create': return router.generateContent.create(value, call);
        case 'native.generate_content.stream': return Array.fromAsync(router.generateContent.stream(value, call));
        case 'models.discover': return router.models.discover(call);
        case 'limits.retrieve': return router.limits.retrieve(call);
        case 'models.list': return router.models.list(call);
        case 'models': return [...new Set((await router.models.list()).map((row) => row.id))];
        default: throw new Error(`unknown public SDK consumer operation ${operation}`);
      }
    };
  });
}
export async function consume(input) { return createConsumer(input)(input); }

if (isInvokedAsMain(import.meta.url)) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  process.stdout.write(`${JSON.stringify(await consume(input))}\n`);
}
