// Use durations from a full endpoint CI run to start the slow files first and
// spread them across shards. The normal project remains available from the root.
import { relative } from "node:path";
import { defineConfig } from "vitest/config";
import type { TestSpecification } from "vitest/node";

import {
  DurationSequencer,
  durationKey,
  readDurations,
  weigher,
} from "../../scripts/vitest-shards.mjs";
import { runOptions } from "../../vitest.shared.ts";
import endpoint from "./vitest.config.ts";

const weight = weigher(
  readDurations(new URL("./vitest-durations.json", import.meta.url)),
);

class EndpointDurationSequencer extends DurationSequencer {
  override time(spec: TestSpecification): number {
    return weight(
      durationKey(
        spec.project.name,
        relative(spec.project.config.root, spec.moduleId),
      ),
    );
  }
}

export default defineConfig({
  test: {
    ...runOptions,
    projects: [endpoint],
    sequence: { sequencer: EndpointDurationSequencer },
  },
});
