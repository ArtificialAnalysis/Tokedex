import { afterAll, beforeAll, describe, test } from "vitest";

import { registerReplay } from "./register.ts";
import { gatewaySide } from "./sides.ts";

const selection = { scope: "compaction", shard: "1/2" } as const;
await registerReplay(selection, [gatewaySide()], {
  afterAll,
  beforeAll,
  describe,
  test,
});
