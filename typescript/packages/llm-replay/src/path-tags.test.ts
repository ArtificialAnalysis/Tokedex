import assert from "node:assert/strict";
import { test } from "vitest";

import { parsePathTags, pathTagPrefix } from "./path-tags.js";

test("path tags compose in one order and strip back to the upstream path", () => {
  const prefix = pathTagPrefix({
    deployment: "xai-grok-b",
    upstreamHost: "api.fireworks.ai",
  });
  assert.equal(prefix, "/_deployment/xai-grok-b/_upstream/api.fireworks.ai");
  assert.deepEqual(parsePathTags(`${prefix}/inference/v1/chat/completions`), {
    deployment: "xai-grok-b",
    upstreamHost: "api.fireworks.ai",
    pathname: "/inference/v1/chat/completions",
  });
  assert.deepEqual(parsePathTags("/_upstream/127.0.0.1:8080/v1/chat/completions"), {
    deployment: undefined,
    upstreamHost: "127.0.0.1:8080",
    pathname: "/v1/chat/completions",
  });
  assert.deepEqual(parsePathTags("/_deployment/a/v1/messages"), {
    deployment: "a",
    upstreamHost: undefined,
    pathname: "/v1/messages",
  });
});

test("an untagged path, or one with tags out of order, is left as it is", () => {
  assert.deepEqual(parsePathTags("/v1/responses"), {
    deployment: undefined,
    upstreamHost: undefined,
    pathname: "/v1/responses",
  });
  // `_deployment` after `_upstream` is part of the upstream path.
  assert.deepEqual(parsePathTags("/_upstream/api.x.ai/_deployment/a/v1/x"), {
    deployment: undefined,
    upstreamHost: "api.x.ai",
    pathname: "/_deployment/a/v1/x",
  });
  assert.equal(pathTagPrefix({}), "");
});

test("a deployment id with a slash is percent-encoded and decoded back", () => {
  const prefix = pathTagPrefix({ deployment: "host--org/model--default", upstreamHost: "api.example.test" });
  assert.equal(prefix, "/_deployment/host--org%2Fmodel--default/_upstream/api.example.test");
  assert.deepEqual(parsePathTags(`${prefix}/v1/chat/completions`), {
    deployment: "host--org/model--default",
    upstreamHost: "api.example.test",
    pathname: "/v1/chat/completions",
  });
});

test("a value that would change the path's shape cannot be a tag", () => {
  assert.throws(() => pathTagPrefix({ deployment: "a*b" }), /cannot be a path tag/u);
  assert.equal(parsePathTags("/_deployment/a%E0/v1/x").deployment, undefined);
  assert.throws(
    () => pathTagPrefix({ upstreamHost: "api.x.ai/v1" }),
    /cannot be a path tag/u,
  );
});
