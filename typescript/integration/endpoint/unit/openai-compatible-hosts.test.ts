import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "vitest";

import { PROVIDER_WIRES } from "@tokedex/llm-replay";
import { OPENAI_COMPATIBLE_HOSTS } from "@tokedex/openai-compatible";

// Replay wires and public Compose files must name every authority host row.

const repoFile = (path: string) =>
  readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");

describe("OpenAI-compatible host rows and their hand-written copies", () => {
  for (const host of OPENAI_COMPATIBLE_HOSTS) {
    it(`${host.providerId}: the replay wire records the row's origin, path and credential`, () => {
      const wire = PROVIDER_WIRES.find(
        (entry) =>
          entry.provider === host.providerId &&
          entry.wire === "chat-completions",
      );
      assert.ok(wire !== undefined, `no chat-completions replay wire`);
      const url = new URL(`${host.origin}${host.pathPrefix}/chat/completions`);
      assert.equal(wire.upstreamBase, url.origin);
      assert.notEqual(wire.match(url), undefined, url.pathname);
      assert.equal(wire.credential, host.credential);
    });

    if ("responses" in host) {
      it(`${host.providerId}: the Responses replay wire records the row's origin, path and credential`, () => {
        const wire = PROVIDER_WIRES.find(
          (entry) =>
            entry.provider === host.providerId && entry.wire === "responses",
        );
        assert.ok(wire !== undefined, `no responses replay wire`);
        const url = new URL(`${host.origin}${host.pathPrefix}/responses`);
        assert.equal(wire.upstreamBase, url.origin);
        assert.notEqual(wire.match(url), undefined, url.pathname);
        assert.equal(wire.credential, host.credential);
      });
    }

    const forwarded = [
      host.credential,
      ...Object.values(
        "slotResolverRefs" in host ? host.slotResolverRefs : {},
      ).map((ref) => ref.reference),
      ...("authProfile" in host
        ? host.authProfile.type === "aws-sigv4"
          ? [
              host.authProfile.accessKeyIdReference,
              host.authProfile.sessionTokenReference,
            ]
          : [host.authProfile.userReference]
        : []),
    ];
    it(`${host.providerId}: compose passes ${forwarded.join(", ")} through`, () => {
      for (const file of ["compose.yaml", "compose.self-host.yaml"]) {
        for (const name of forwarded) {
          assert.match(
            repoFile(file),
            new RegExp(`^\\s+- ${name}$`, "mu"),
            `${file}: ${name}`,
          );
        }
      }
    });
  }
});
