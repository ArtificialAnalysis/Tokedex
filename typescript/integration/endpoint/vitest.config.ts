// The endpoint suite's offline unit tests, a project of the root
// `typescript/vitest.config.ts`: `pnpm exec vitest run --project
// @tokedex/_endpoint-integration` from `typescript/`. The live matrix runner is
// `vitest.live.config.ts`; the mocked replay is `vitest.replay.config.ts`.
import { fileURLToPath } from "node:url";

import { defineTestProject } from "../../vitest.shared.ts";
import { sourceAliases } from "../../vitest.source.ts";

export default defineTestProject(
  "@tokedex/_endpoint-integration",
  fileURLToPath(new URL(".", import.meta.url)),
  ["unit/**/*.test.ts"],
  { resolve: { alias: sourceAliases() } },
);
