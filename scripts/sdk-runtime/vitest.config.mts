// The SDK runtime tooling's own tests, a Vitest project of its own: the live
// qualification tools, the consumer harness they drive in TypeScript, Python
// and Rust, the TypeScript reference checks, and the SDK checks the parity
// corpus cannot express (fresh processes, exact 64-bit digits, a gateway body
// limit, tool-helper callbacks, a mocked clock). It needs the Python venv
// (`uv sync` in python/) and the Rust consumers (`cargo build -p tokedex -p
// tokedex-engine --example sdk_consumer --example engine_consumer`), so the
// workspace's own Vitest run leaves it out: from typescript/, run it with
// `pnpm exec vitest run --config "$PWD/../scripts/sdk-runtime/vitest.config.mts"`, as
// parity.yml does.
import { definePackageConfig } from '../../typescript/vitest.shared.ts';

export default definePackageConfig(import.meta.url, { test: { name: 'sdk-runtime', include: ['*.test.mjs'] } });
