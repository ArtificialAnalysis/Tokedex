// Type-only locks for the public run entry point. This project is pre-release, so
// the old helper is deliberately absent rather than retained as an alias.

import * as core from './index.js';
import type { TokedexRouter, RunResult } from './index.js';
import * as z from 'zod';

declare const router: TokedexRouter;

const promptResult: Promise<RunResult> = core.run(router, 'hello', { tools: [] });
const messageResult: Promise<RunResult> = core.run(router, {
  messages: [{ role: 'user', content: 'hello' }],
  tools: [],
});

void promptResult;
void messageResult;

const typedResult = core.run(router, 'hello', {
  tools: [],
  outputSchema: z.object({ answer: z.string() }),
});
void typedResult.then((result) => {
  if (result.terminationReason === 'completed') {
    const answer: string = result.output.answer;
    void answer;
  } else {
    // @ts-expect-error max_steps deliberately carries no partial output
    void result.output;
  }
});

void promptResult.then((result) => {
  // @ts-expect-error schema-less runs retain the original result shape
  void result.output;
});

async function checkRunStreamTypes(): Promise<void> {
  for await (const event of core.runStream(router, 'hello', {
    tools: [],
    outputSchema: z.object({ answer: z.string() }),
  })) {
    if (event.type === 'model.delta') {
      const text: string | undefined = event.delta.text;
      void text;
    }
    if (event.type === 'run.completed' && event.result.terminationReason === 'completed') {
      const answer: string = event.result.output.answer;
      void answer;
    }
    if (event.type === 'run.completed' && event.result.terminationReason === 'max_steps') {
      // @ts-expect-error max_steps never carries output
      void event.result.output;
    }
  }

  for await (const event of core.runStream(router, 'hello', { tools: [] })) {
    if (event.type === 'run.completed') {
      // @ts-expect-error schema-less streaming runs retain the old RunResult shape
      void event.result.output;
    }
  }
}

void checkRunStreamTypes;

// @ts-expect-error runToolLoop was removed; run() is the multi-step contract
void core.runToolLoop;

// @ts-expect-error the route owns the model on the core entry point
void core.run(router, 'hello', { model: 'model-from-options', tools: [] });
