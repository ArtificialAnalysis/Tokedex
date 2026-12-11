import { afterAll, beforeAll, describe, test } from "vitest";

import { registerReplay } from "./register.ts";
import { gatewaySide } from "./sides.ts";

const selection = { scope: "continuation-loss", shard: "3/4" } as const;
await registerReplay(selection, [gatewaySide()], {
  afterAll,
  beforeAll,
  describe,
  test,
});
