// The root config with `--shard` dealing test files by their recorded times
// (scripts/vitest-durations.json) instead of by path hash, and each run
// starting its slowest files first: `pnpm exec vitest run --config
// vitest.durations.config.ts --project <name> --shard <n>/<count>`. gateway.yml's
// unit jobs run this way; see scripts/vitest-shards.mjs.
import { defineConfig, mergeConfig } from 'vitest/config';

import { DurationSequencer } from './scripts/vitest-shards.mjs';
import root from './vitest.config.ts';

export default mergeConfig(root, defineConfig({ test: { sequence: { sequencer: DurationSequencer } } }));
