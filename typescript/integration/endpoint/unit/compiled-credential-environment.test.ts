import assert from "node:assert/strict";
import { test } from "vitest";

import { LOCAL_PLACEHOLDER } from "@tokedex/llm-replay";

import {
  compiledCredentialEnvironment,
  compiledSlotEnvironment,
} from "../targets/gateway-compiled.ts";

// An invented signing Deployment: its secret is the credential reference, and
// its reviewed profile names an access key id and a session token beside it.
const signed = {
  deploymentId: "fixture-signed--fixture-model--default",
  providerId: "fixture-signed",
  providerApiOrigin: "https://fixture-service.{region}.amazonaws.com",
  slots: {
    region: {
      kind: "host-label",
      pattern: "^[a-z]{2}(?:-[a-z]+){1,2}-[0-9]{1,2}$",
    },
  },
  slotResolverRefs: {
    region: { kind: "environment", reference: "FIXTURE_SIGNED_REGION" },
  },
  credentialResolverRef: {
    kind: "environment",
    reference: "FIXTURE_SIGNED_SECRET",
  },
  operations: [
    {
      authProfileId: "fixture.sigv4",
      authProfile: {
        type: "aws-sigv4",
        service: "fixture-service",
        accessKeyIdReference: "FIXTURE_SIGNED_KEY_ID",
        sessionTokenReference: "FIXTURE_SIGNED_TOKEN",
      },
    },
  ],
  upstreamModelId: "fixture-model",
};
const authority = {
  tenantId: "production",
  input: { deployments: [signed] },
} as never;

test("replay gives a signing deployment's required companion a synthetic key id and leaves an optional one unset", () => {
  assert.deepEqual(
    compiledCredentialEnvironment(
      authority,
      {},
      { live: false, environment: {}, memberProof: true },
    ),
    {
      FIXTURE_SIGNED_SECRET: LOCAL_PLACEHOLDER,
      FIXTURE_SIGNED_KEY_ID: "AKIDLOCALREPLAYSTUB",
    },
  );
});

test("a replay or record session leaves a signing deployment unready, with no placeholder or companion", () => {
  // Its endpoint setting is present, as in a record run with the region
  // configured, and the gateway receives it; still no credential, so the
  // gateway never chooses the member.
  const environment = {
    FIXTURE_SIGNED_REGION: "eu-west-1",
    FIXTURE_SIGNED_KEY_ID: "AKIDFIXTURE",
  };
  assert.deepEqual(compiledSlotEnvironment(authority, {}, environment), {
    FIXTURE_SIGNED_REGION: "eu-west-1",
  });
  assert.deepEqual(
    compiledCredentialEnvironment(authority, {}, { live: false, environment }),
    {},
  );
});

test("a live run reads a signing deployment's companions from the serving environment", () => {
  assert.deepEqual(
    compiledCredentialEnvironment(
      authority,
      {},
      {
        live: true,
        environment: {
          FIXTURE_SIGNED_SECRET: "fixture-secret",
          FIXTURE_SIGNED_KEY_ID: "AKIDFIXTURE",
          FIXTURE_SIGNED_TOKEN: "fixture-token",
          AWS_ACCESS_KEY_ID: "never-read",
        },
      },
    ),
    {
      FIXTURE_SIGNED_SECRET: "fixture-secret",
      FIXTURE_SIGNED_KEY_ID: "AKIDFIXTURE",
      FIXTURE_SIGNED_TOKEN: "fixture-token",
    },
  );
});

test("a companion is never passed on as a slot value", () => {
  const borrowing = {
    tenantId: "production",
    input: {
      deployments: [
        {
          ...signed,
          slotResolverRefs: {
            region: { kind: "environment", reference: "FIXTURE_SIGNED_KEY_ID" },
          },
        },
      ],
    },
  } as never;
  assert.deepEqual(
    compiledSlotEnvironment(
      borrowing,
      {},
      { FIXTURE_SIGNED_KEY_ID: "us-east-1" },
    ),
    {},
  );
  assert.deepEqual(
    compiledSlotEnvironment(
      authority,
      {},
      { FIXTURE_SIGNED_REGION: "us-east-1" },
    ),
    { FIXTURE_SIGNED_REGION: "us-east-1" },
  );
});
