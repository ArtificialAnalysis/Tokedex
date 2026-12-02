import { createRouter, run, tool } from '@tokedex/core';
import { createObservabilityRecorder, createOtelHttpDrain, fingerprintSecret } from '@tokedex/gateway';
import { openai } from '@tokedex/openai';
import * as z from 'zod';

const apiKey = process.env.OPENAI_API_KEY ?? '';
if (apiKey === '') {
  throw new Error('OPENAI_API_KEY is required to run the observability agent example.');
}

const ingestToken = process.env.TOKEDEX_OBSERVABILITY_INGEST_TOKEN ?? '';
if (ingestToken === '') {
  throw new Error('TOKEDEX_OBSERVABILITY_INGEST_TOKEN is required: set the same value on the gateway to mount its OTLP ingest.');
}
const gatewayUrl = (process.env.TOKEDEX_GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const trajectoryId = `traj_ts_agent_${crypto.randomUUID()}`;
const recorder = createObservabilityRecorder({
  otelDrains: [
    createOtelHttpDrain({
      url: `${gatewayUrl}/observability/v1/traces`,
      headers: { Authorization: `Bearer ${ingestToken}` },
    }),
  ],
});
const context = {
  endpoint: 'direct' as const,
  agentName: 'agent-demo',
  trajectoryId,
  traceId: `trace_ts_agent_${crypto.randomUUID()}`,
  projectId: 'typescript-agent',
  projectName: 'TypeScript agent',
  traceEnabled: true,
  captureText: true,
  tags: ['agent', 'typescript', 'run'],
  keyHash: await fingerprintSecret(apiKey, 'openai'),
  keyLabel: 'OPENAI_API_KEY',
  routePrices: [
    {
      provider: 'openai',
      model: 'gpt-6-luna',
      price: { input: 0.1, cachedInput: 0.01, output: 0.5 },
    },
  ],
};

const sink = recorder.sinkFor(context);
const observer = recorder.observerFor?.(context);
const router = createRouter({
  routes: [{ provider: openai({ apiKey, keepRaw: true }), model: 'gpt-6-luna', tags: ['agent'] }],
  sinks: sink === undefined ? [] : [sink],
  observers: observer === undefined ? [] : [observer],
});

const describeRouterCapability = tool({
  name: 'describe_router_capability',
  description: 'Return one concrete Tokedex capability for the requested area.',
  parameters: z.object({
    area: z.enum(['routing', 'observability', 'costs']),
  }),
  execute: ({ area }) => {
    if (area === 'routing') return 'Tokedex can route a canonical chat request across multiple provider clients.';
    if (area === 'observability') return 'Tokedex can emit spans into the gateway dashboard with tags, projects, and trajectory ids.';
    return 'Tokedex records Input tokens, Cached input tokens, Output tokens, cache write tokens, and estimated cost per model/provider/key/tag.';
  },
});

const result = await run(
  router,
  {
    messages: [
      {
        role: 'system',
        content:
          'You are a concise Tokedex demo agent. Use the provided tool once, then explain what was logged in observability.',
      },
      {
        role: 'user',
        content:
          'Use the tool for observability and answer in two short bullet points. Mention that this run should appear as one agent trajectory with spans.',
      },
    ],
    tools: [describeRouterCapability],
    // gpt-6-luna takes tools on Chat Completions only with reasoning effort "none".
    reasoning: { effort: 'none' },
    maxSteps: 3,
  },
  { tags: ['sleep-run', 'observability-seed'] }
);

console.log(result.finalResponse.text);
console.log(`Run completed after ${result.steps.length} model step(s).`);
console.log(`Logged trajectory: ${trajectoryId}`);
