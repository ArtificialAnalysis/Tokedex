import { afterAll, beforeAll, describe, test } from "vitest";

import { registerEndpointIntegrationSuite } from "./register-suite.ts";
import { prepareEndpointIntegrationRun } from "./run/run.ts";
import { resolveIntegrationTarget } from "./run/target.ts";

await registerEndpointIntegrationSuite(
  async () => {
    const target = await resolveIntegrationTarget();
    return prepareEndpointIntegrationRun({
      target,
      continuationCustody: "embedded",
      continuationHttpBoundary: "authenticated-entrypoint",
    });
  },
  {
    afterAll,
    beforeAll,
    describe,
    test,
  },
);
