import assert from "node:assert/strict";
import { test } from "vitest";

import { compiledSlotEnvironment } from "../targets/gateway-compiled.ts";

// Invented Deployments: one on a tenant-templated host, one on a fixed origin.
const templated = {
  deploymentId: "fixture-templated--fixture-model--default",
  providerId: "fixture-templated",
  providerApiOrigin: "https://{tenant}.templated.example/messages",
  slots: {
    tenant: { kind: "host-label", pattern: "^[a-z0-9][a-z0-9-]{1,62}$" },
  },
  slotResolverRefs: {
    tenant: { kind: "environment", reference: "FIXTURE_TENANT_NAME" },
  },
  credentialResolverRef: {
    kind: "environment",
    reference: "FIXTURE_TEMPLATED_API_KEY",
  },
  upstreamModelId: "fixture-model",
};
const fixed = {
  deploymentId: "fixture-fixed--fixture-model--default",
  providerId: "fixture-fixed",
  providerApiOrigin: "https://fixed.example",
  credentialResolverRef: {
    kind: "environment",
    reference: "FIXTURE_FIXED_API_KEY",
  },
  upstreamModelId: "fixture-model",
};
const authority = {
  tenantId: "production",
  input: { deployments: [templated, fixed] },
} as never;

test("a templated endpoint the environment cannot resolve is left unready, as the gateway leaves it", () => {
  assert.deepEqual(compiledSlotEnvironment(authority, {}, {}), {});
  // A value the slot's grammar refuses is not passed on either.
  assert.deepEqual(
    compiledSlotEnvironment(
      authority,
      {},
      { FIXTURE_TENANT_NAME: "Not A Host Label" },
    ),
    {},
  );
});

test("a templated endpoint the environment resolves passes its slot values, and nothing else", () => {
  assert.deepEqual(
    compiledSlotEnvironment(
      authority,
      {},
      {
        FIXTURE_TENANT_NAME: "synthetic-tenant",
        FIXTURE_TEMPLATED_API_KEY: "never-a-slot",
      },
    ),
    { FIXTURE_TENANT_NAME: "synthetic-tenant" },
  );
});
