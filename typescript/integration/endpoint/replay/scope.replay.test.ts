import { afterAll, beforeAll, describe, test } from "vitest";

import { registerReplay, replaySelectionFrom } from "./register.ts";
import { publicReplaySide } from "./sides.ts";

// A mocked replay of any scope on the self-host gateway alone, selected by
// AA_ROUTER_REPLAY_SCOPE (see replaySelectionFrom); AA_ROUTER_REPLAY_TARGETS
// may name gateway-compiled instead.
await registerReplay(replaySelectionFrom(process.env), [publicReplaySide()], {
  afterAll,
  beforeAll,
  describe,
  test,
});
