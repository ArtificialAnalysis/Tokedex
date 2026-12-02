// The ESLint rule tests: `pnpm exec vitest run --project eslint`.
import { definePackageConfig } from '../vitest.shared.ts';

export default definePackageConfig(import.meta.url, { test: { include: ['*.test.ts'] } });
