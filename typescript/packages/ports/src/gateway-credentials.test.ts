import assert from "node:assert/strict";
import { test } from "vitest";
import {
  MAX_BEARER_AUTHORIZATION_LENGTH,
  MAX_CREDENTIAL_TOKEN_LENGTH,
  assertGatewayCredentialToken,
  isGatewayCredentialToken,
  parseGatewayBearerAuthorization,
} from "./gateway-credentials.js";

test("shared gateway credential grammar accepts bounded opaque transport tokens", () => {
  for (const token of [
    "x",
    "tokedex_vk_01ARZ3NDEKTSV4RRFFQ69G5FAV_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd",
    "aar_dev_np.devh_0123456789abcdef0123456789abcdef.Abcdefghijklmnopqrstuvwxyz0123456789_-ABCDE",
    "x".repeat(MAX_CREDENTIAL_TOKEN_LENGTH),
  ]) {
    assert.equal(isGatewayCredentialToken(token), true, token);
    assert.equal(parseGatewayBearerAuthorization(`Bearer ${token}`), token);
  }
});

test("shared gateway credential grammar rejects ambiguous and oversized carriers before verification", () => {
  for (const value of [
    undefined,
    "",
    "Basic token",
    "Bearer",
    "Bearer\ttoken",
    "Bearer token,token",
    `Bearer ${"x".repeat(MAX_CREDENTIAL_TOKEN_LENGTH + 1)}`,
    `Bearer ${" ".repeat(MAX_BEARER_AUTHORIZATION_LENGTH)}`,
  ]) {
    assert.equal(parseGatewayBearerAuthorization(value), undefined, String(value));
  }
  assert.equal(
    parseGatewayBearerAuthorization(
      `Bearer ${" ".repeat(MAX_BEARER_AUTHORIZATION_LENGTH - "Bearer ".length - 1)}x`,
    ),
    "x",
  );
  for (const token of [
    "",
    "has space",
    "has\ttab",
    "has,comma",
    "é",
    "x".repeat(MAX_CREDENTIAL_TOKEN_LENGTH + 1),
  ]) {
    assert.equal(isGatewayCredentialToken(token), false, JSON.stringify(token));
    assert.throws(() => assertGatewayCredentialToken(token), RangeError);
  }
});
