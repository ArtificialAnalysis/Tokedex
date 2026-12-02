// Type-only test for `ToolDef.execute` bivariance. If `execute` is ever
// reverted from method-shorthand to arrow-typed-field, mixing concrete
// `ToolDef<{ x: ... }>` instances in a `ReadonlyArray<ToolDef>` slot
// stops type-checking — and this file stops compiling.

import * as z from 'zod';
import { tool, type ToolDef } from './tools.js';

const cityTool = tool({
  name: 'get_weather',
  description: 'get current weather for a city',
  parameters: z.object({ city: z.string() }),
  execute: ({ city }) => `sunny in ${city}`,
});

const ageTool = tool({
  name: 'birthday',
  description: 'next birthday age',
  parameters: z.object({ age: z.number() }),
  execute: ({ age }) => age + 1,
});

// ✅ Mixing concrete-typed ToolDefs in one wider array — the
// bivariance load-bearing case. `run` requires this to work.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const mixedTools: ReadonlyArray<ToolDef> = [cityTool, ageTool];

// ✅ A tool with no execute callback also fits the wider array.
const ignoredTool = tool({
  name: 'no-exec',
  description: 'no execute callback',
  parameters: z.object({ value: z.string() }),
});
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const mixedWithNoExec: ReadonlyArray<ToolDef> = [cityTool, ignoredTool];
