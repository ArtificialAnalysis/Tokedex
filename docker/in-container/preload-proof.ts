import assert from "node:assert/strict";

export async function main(): Promise<void> {
  const url = "https://replacement.invalid/v1/chat/completions";
  const options = {
    method: "POST",
    headers: { authorization: "Bearer synthetic-openai-key" },
    body: JSON.stringify({ model: "replacement-native" }),
  };
  const rejected: readonly [string, RequestInit][] = [
    ["https://wrong.invalid/v1/chat/completions", options],
    [url, { ...options, body: JSON.stringify({ model: "public-alias" }) }],
    [url, { ...options, method: "PUT" }],
    [
      url,
      {
        ...options,
        headers: {},
        body: JSON.stringify({
          model: "replacement-native",
          probe: "wrong-key",
        }),
      },
    ],
  ];
  for (const [target, request] of rejected)
    await assert.rejects(fetch(target, request), /unsealed provider request/);
  const response = await fetch(url, options);
  assert.equal((await response.json()).model, "replacement-native");
  await assert.rejects(fetch(url, options), /duplicate provider attempt/);
  const googleOptions = {
    method: "POST",
    headers: { "x-goog-api-key": "synthetic-google-key" },
    body: "{}",
  };
  await assert.rejects(
    fetch(
      "https://replacement.invalid/v1beta/models/google-alias:generateContent",
      googleOptions,
    ),
    /unsealed provider request/,
  );
  const google = await fetch(
    "https://replacement.invalid/v1beta/models/google-native:generateContent",
    googleOptions,
  );
  assert.equal((await google.json()).modelVersion, "google-native");
}
