import { tool } from '@tokedex/core';
import * as z from 'zod';

export const getWeather = tool({
  name: 'get_weather',
  description: 'Get the current weather for a city.',
  parameters: z.object({ city: z.string() }),
  // Real tools fetch external data; hardcoded here for demo determinism.
  execute: ({ city }) => `It is 72°F and sunny in ${city}.`,
});
