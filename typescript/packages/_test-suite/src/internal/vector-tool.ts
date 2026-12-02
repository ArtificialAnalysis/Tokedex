import * as z from 'zod';

// Core source, as the runners use: the vector exporter must never read stale dist output.
import { tool, type ToolDef } from '../../../core/src/index.js';

import type { RunVectorTool } from '../run-conformance.js';

/** A run vector's tool: string parameters, and scripted outcomes when it has an execute callback. */
export function vectorTool(toolSpec: RunVectorTool, executionOrder: string[]): ToolDef {
  const shape: Record<string, z.ZodString> = {};
  for (const name of toolSpec.stringParameters) shape[name] = z.string();
  const parameters = z.object(shape);
  if (toolSpec.outcomes === undefined) {
    return tool({ name: toolSpec.name, description: toolSpec.description, parameters });
  }

  let invocation = 0;
  return tool({
    name: toolSpec.name,
    description: toolSpec.description,
    parameters,
    execute: () => {
      executionOrder.push(toolSpec.name);
      const outcome = toolSpec.outcomes?.[invocation];
      invocation += 1;
      if (outcome === undefined) throw new Error(`no scripted outcome for ${toolSpec.name} invocation ${invocation}`);
      if ('error' in outcome) throw new Error(outcome.error);
      return outcome.result;
    },
  });
}
