import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

import type { CompiledBindingIdentity } from "@tokedex/engine";
import { replayProviderBindings } from "../mock/replay-bindings.ts";
import { startMockProxy } from "../mock/server.ts";
import {
  assertSlotValuesAbsent,
  generateScannedFixtures,
} from "../mock/slot-leftovers.ts";

// An invented account on the reviewed Cloudflare wire: only the slot shape is real.
const REAL = "feedfacefeedfacefeedfacefeedface";
const deployment = {
  deploymentId: "cloudflare-chat-completions--invented/model--default",
  providerId: "cloudflare",
  providerApiId: "cloudflare-chat-completions",
  providerApiOrigin:
    "https://api.cloudflare.com/client/v4/accounts/{account}/ai",
  providerTenantId: "cloudflare-default",
  credentialResolverRef: {
    kind: "environment",
    reference: "INVENTED_SLOT_KEY",
  },
  slotResolverRefs: {
    account: { kind: "environment", reference: "INVENTED_ACCOUNT_ID" },
  },
  slots: { account: { kind: "path-segment", pattern: "^[0-9a-f]{32}$" } },
  upstreamModelId: "invented/model",
  operations: [
    {
      providerDialectId: "openai.chat-completions",
      authProfileId: "cloudflare.bearer",
    },
  ],
} as unknown as CompiledBindingIdentity["deployment"];

test("a record run binds a templated slot: the gateway gets a synthetic value, the provider the real one, and the row the template", async () => {
  const bindings = replayProviderBindings([deployment], {
    INVENTED_ACCOUNT_ID: REAL,
  });
  const synthetic = bindings.environment.INVENTED_ACCOUNT_ID!;
  assert.notEqual(synthetic, REAL);
  assert.deepEqual(bindings.sensitive, [REAL]);
  const seen: string[] = [];
  const upstream = createServer((request, response) => {
    seen.push(request.url ?? "");
    response.writeHead(200, { "content-type": "application/json" });
    // A provider that echoes the account must not put it in the recording.
    response.end(
      JSON.stringify({
        id: `chatcmpl-${REAL}`,
        object: "chat.completion",
        model: "invented/model",
        choices: [],
      }),
    );
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const directory = await mkdtemp(join(tmpdir(), "record-slot-"));
  const recordingPath = join(directory, "recordings.jsonl");
  const proxy = await startMockProxy({
    mode: "record",
    credentials: {
      CLOUDFLARE_WORKERS_AI_API_KEY: "invented-recorder-key-0123456789",
    },
    upstreamBases: {
      cloudflare: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    },
    providerWires: bindings.providerWires,
    recordingPath,
  });
  try {
    const response = await fetch(
      `${proxy.origin}/_upstream/api.cloudflare.com/client/v4/accounts/${synthetic}/ai/v1/chat/completions`,
      {
        method: "POST",
        headers: { authorization: "Bearer local-provider-stub" },
        body: JSON.stringify({
          model: "invented/model",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
    );
    assert.equal(
      response.status,
      200,
      `${await response.clone().text()} ${JSON.stringify(proxy.takeRecordRefusals())}`,
    );
    assert.deepEqual(seen, [
      `/client/v4/accounts/${REAL}/ai/v1/chat/completions`,
    ]);
    const row = JSON.parse((await readFile(recordingPath, "utf8")).trim()) as {
      path: string;
      effective_upstream_origin: string;
    };
    assert.equal(
      row.path,
      "/client/v4/accounts/%7Baccount%7D/ai/v1/chat/completions",
    );
    assert.equal(row.effective_upstream_origin, "https://api.cloudflare.com");
    await assertSlotValuesAbsent([directory], bindings.sensitive);
  } finally {
    upstream.close();
    await proxy.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a record run fails when a copy of a real slot setting remains in any output, in any encoding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "record-slot-leftover-"));
  try {
    await writeFile(
      join(directory, "clean.json"),
      JSON.stringify({ path: "/client/v4/accounts/%7Baccount%7D/ai" }),
    );
    await assertSlotValuesAbsent(
      [directory, join(directory, "absent")],
      [REAL],
    );
    const perCharacter = (escape: (code: string) => string) =>
      [...REAL]
        .map((character) =>
          escape(character.charCodeAt(0).toString(16).padStart(2, "0")),
        )
        .join("");
    for (const form of [
      REAL,
      REAL.toUpperCase(),
      perCharacter((hex) => `%${hex}`),
      perCharacter((hex) => `\\u00${hex}`),
      encodeURIComponent(perCharacter((hex) => `%${hex}`)),
    ]) {
      await writeFile(
        join(directory, "run.log"),
        `GET https://api.cloudflare.com/client/v4/accounts/${form}/ai`,
      );
      await assert.rejects(
        assertSlotValuesAbsent([directory], [REAL]),
        (error: Error) =>
          /remains in 1 output file/u.test(error.message) &&
          !error.message.includes(REAL),
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  // A setting outside its reviewed pattern is refused before any binding.
  assert.throws(
    () =>
      replayProviderBindings([deployment], {
        INVENTED_ACCOUNT_ID: "not-an-account",
      }),
    /does not satisfy its reviewed pattern/u,
  );
});

test("a failed slot scan during fixture generation leaves the fixture store untouched", async () => {
  const store = await mkdtemp(join(tmpdir(), "record-slot-store-"));
  try {
    await writeFile(join(store, "kept.json"), "{}\n");
    await assert.rejects(
      generateScannedFixtures(store, [REAL], async (root) => {
        const leaked = join(root, "leaked.json");
        await writeFile(leaked, JSON.stringify({ origin: `accounts/${REAL}` }));
        await writeFile(join(root, "kept.json"), "changed\n");
        return [leaked];
      }),
      /remains in 1 output file/u,
    );
    assert.deepEqual(await readdir(store), ["kept.json"]);
    assert.equal(await readFile(join(store, "kept.json"), "utf8"), "{}\n");
    const written = await generateScannedFixtures(
      store,
      [REAL],
      async (root) => {
        const clean = join(root, "clean.json");
        await writeFile(clean, "{}\n");
        return [clean];
      },
    );
    assert.deepEqual(written, [join(store, "clean.json")]);
    assert.deepEqual((await readdir(store)).sort(), [
      "clean.json",
      "kept.json",
    ]);
  } finally {
    await rm(store, { recursive: true, force: true });
  }
});
