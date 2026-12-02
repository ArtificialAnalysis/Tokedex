import assert from "node:assert/strict";
import { test } from "vitest";

import {
  LOCAL_PLACEHOLDER,
  matchProviderWire as findProviderWire,
  replayProvider,
  wireForProtocol,
} from "../mock/providers.ts";

function url(path: string) {
  return new URL(path, "http://127.0.0.1:9999");
}

function matchProviderWire(url: URL) {
  const match = findProviderWire(url);
  assert.ok(match);
  return match;
}

test("observed paths resolve to their provider wires", () => {
  const responses = matchProviderWire(url("/v1/responses"));
  assert.equal(responses.entry.provider, "openai");
  assert.equal(responses.entry.wire, "responses");
  const chat = matchProviderWire(url("/v1/chat/completions"));
  assert.equal(chat.entry.wire, "chat-completions");
  const messages = matchProviderWire(url("/v1/messages"));
  assert.equal(messages.entry.provider, "anthropic");
  assert.equal(findProviderWire(url("/v1/embeddings")), undefined);
});

test("google's model and streaming variant come from the URL path", () => {
  const plain = matchProviderWire(
    url("/v1beta/models/gemini-2.5-flash:generateContent"),
  );
  assert.equal(plain.entry.provider, "google");
  assert.equal(plain.match.model, "gemini-2.5-flash");
  assert.equal(plain.match.streaming, false);
  assert.equal(plain.entry.modelFrom({}, plain.match), "gemini-2.5-flash");
  assert.equal(plain.entry.streamRequested({}, plain.match), false);

  const streaming = matchProviderWire(
    url("/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse"),
  );
  assert.equal(streaming.match.streaming, true);
  assert.equal(streaming.entry.streamRequested({}, streaming.match), true);
});

test("every inbound protocol maps to each provider's native wire", () => {
  // The gateway re-encodes all inbound protocols to the provider's own
  // gateway variant: OpenAI's canonical Responses API, Anthropic Messages, Google
  // generateContent.
  for (const protocol of ["responses", "chat-completions", "messages"]) {
    assert.equal(wireForProtocol("openai", protocol), "responses");
    assert.equal(wireForProtocol("anthropic", protocol), "messages");
    assert.equal(wireForProtocol("azure", protocol), "messages");
    assert.equal(wireForProtocol("google", protocol), "generate-content");
  }
  for (const protocol of ["responses", "chat-completions", "messages"]) {
    assert.equal(
      wireForProtocol("xai", protocol),
      protocol === "chat-completions" ? "chat-completions" : "responses",
    );
    assert.equal(wireForProtocol("fireworks", protocol), "chat-completions");
  }
  assert.throws(
    () => wireForProtocol("fixture-unknown-provider", "responses"),
    /unknown provider/u,
  );
});

test("an OpenAI-only Group's Responses traffic posts Responses on a Chat-upstream gateway variant", () => {
  assert.equal(
    wireForProtocol("openai", "responses", "chat-completions", true),
    "responses",
  );
  for (const protocol of ["chat-completions", "messages"]) {
    assert.equal(
      wireForProtocol("openai", protocol, "chat-completions", true),
      "chat-completions",
    );
  }
  assert.equal(
    wireForProtocol("openai", "responses", "chat-completions", false),
    "chat-completions",
  );
});

test("each provider swaps auth in its own header shape", () => {
  const openai = matchProviderWire(url("/v1/responses")).entry;
  assert.deepEqual(openai.authHeaders("test-key", {}), {
    authorization: "Bearer test-key",
  });
  assert.ok(
    openai.placeholderPresented({
      authorization: `Bearer ${LOCAL_PLACEHOLDER}`,
    }),
  );
  assert.ok(!openai.placeholderPresented({ authorization: "Bearer other" }));
  assert.ok(openai.credentialLike({ authorization: "Bearer sk-real" }));

  const anthropic = matchProviderWire(url("/v1/messages")).entry;
  assert.deepEqual(
    anthropic.authHeaders("test-key", { "anthropic-version": "2023-06-01" }),
    { "anthropic-version": "2023-06-01", "x-api-key": "test-key" },
  );
  assert.deepEqual(anthropic.authHeaders("test-key", {}), {
    "x-api-key": "test-key",
  });
  assert.ok(anthropic.placeholderPresented({ "x-api-key": LOCAL_PLACEHOLDER }));
  assert.ok(anthropic.credentialLike({ "x-api-key": "sk-ant-real" }));

  const google = matchProviderWire(
    url("/v1beta/models/gemini-2.5-flash:generateContent"),
  ).entry;
  assert.deepEqual(google.authHeaders("test-key", {}), {
    "x-goog-api-key": "test-key",
  });
  assert.ok(
    google.placeholderPresented({ "x-goog-api-key": LOCAL_PLACEHOLDER }),
  );
  assert.ok(google.credentialLike({ "x-goog-api-key": "AIzaSyExample" }));
});

test("an OpenAI-compatible deployment replays as the host its base URL names", () => {
  const deployment = (base_url?: string) => ({
    provider: "openai-compatible",
    base_url,
  });
  assert.equal(replayProvider(deployment("https://api.x.ai")), "xai");
  assert.equal(
    replayProvider(deployment("https://api.fireworks.ai/inference")),
    "fireworks",
  );
  assert.equal(replayProvider({ provider: "anthropic" }), "anthropic");
  assert.throws(
    () => replayProvider(deployment("https://api.together.xyz")),
    /no replay wire serves/u,
  );
  assert.throws(() => replayProvider(deployment()), /no replay wire serves/u);
});
