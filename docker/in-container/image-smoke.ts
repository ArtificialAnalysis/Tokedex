import assert from "node:assert/strict";

export type SmokeCase = Readonly<{
  publicModelId: string;
  upstreamModelId: string;
  url: string;
}>;
export type ImageSmokeInput = Readonly<{
  baseUrl: string;
  masterKey: string;
  cases: Readonly<Record<string, SmokeCase>>;
  configurationContentDigest: string;
  restart?: boolean;
}>;

// The master key opens the control plane only: `/v1` takes an inference key,
// so the smoke mints one first and sends every inference call with it.
async function mintInferenceKey(
  input: ImageSmokeInput,
  master: Record<string, string>,
): Promise<string> {
  const minted = await fetch(`${input.baseUrl}/control/v1/inference-keys`, {
    method: "POST",
    headers: master,
    body: JSON.stringify({ name: "compiled-image-smoke", allowedModels: null }),
  });
  const text = await minted.text();
  assert.equal(
    minted.status,
    201,
    `minting an inference key returned ${minted.status}: ${text}`,
  );
  const { token } = JSON.parse(text) as { token?: unknown };
  assert.ok(
    typeof token === "string" && token !== "",
    `minting an inference key returned no token: ${text}`,
  );
  return token;
}

export async function main(input: ImageSmokeInput): Promise<void> {
  const master = {
    authorization: `Bearer ${input.masterKey}`,
    "content-type": "application/json",
  };
  const token = await mintInferenceKey(input, master);
  const inference = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  const selected = (protocol: string): SmokeCase => {
    const value = input.cases[protocol];
    assert.ok(value, `no smoke selection for ${protocol}`);
    return value;
  };
  const call = async (
    path: string,
    body: unknown,
    headers: Record<string, string> = inference,
  ): Promise<Record<string, unknown>> => {
    const response = await fetch(`${input.baseUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    assert.equal(
      response.status,
      200,
      `${path} returned ${response.status}: ${await response.clone().text()}`,
    );
    return (await response.json()) as Record<string, unknown>;
  };
  const chat = selected("openai.chat-completions").publicModelId;
  if (input.restart) {
    await call("/v1/chat/completions", {
      model: chat,
      messages: [{ role: "user", content: "restart" }],
    });
    return;
  }
  const models = await fetch(`${input.baseUrl}/v1/models`, {
    headers: inference,
  });
  assert.equal(models.status, 200, "compiled discovery unavailable");
  const discovery = (await models.json()) as {
    object?: unknown;
    data?: unknown[];
  };
  assert.equal(discovery.object, "list");
  assert.ok(
    Array.isArray(discovery.data) && discovery.data.length > 0,
    "compiled discovery returned no models",
  );
  const inventoryResponse = await fetch(
    `${input.baseUrl}/control/v1/catalogue/groups`,
    { headers: master },
  );
  assert.equal(inventoryResponse.status, 200, "compiled inventory unavailable");
  const inventory = (await inventoryResponse.json()) as {
    data?: { configurationContentDigest?: unknown }[];
  };
  assert.ok(
    Array.isArray(inventory.data) &&
      inventory.data.length > 0 &&
      inventory.data.every(
        (group) =>
          group.configurationContentDigest === input.configurationContentDigest,
      ),
    "image authority differs from smoke selection",
  );
  await call("/v1/chat/completions", {
    model: chat,
    messages: [{ role: "user", content: "hello" }],
  });
  const stream = await fetch(`${input.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: inference,
    body: JSON.stringify({
      model: chat,
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    }),
  });
  assert.equal(stream.status, 200);
  assert.ok(stream.headers.get("content-type")?.includes("text/event-stream"));
  assert.ok(
    (await stream.text()).includes("data: [DONE]"),
    "streamed compiled chat omitted terminal protocol",
  );
  const responses = selected("openai.responses").publicModelId;
  const first = await call("/v1/responses", {
    model: responses,
    input: "hello",
  });
  assert.equal(
    typeof first.id,
    "string",
    "Responses dialect omitted a response id",
  );
  await call("/v1/responses", {
    model: responses,
    input: "continue",
    previous_response_id: first.id,
  });
  await call("/v1/messages", {
    model: selected("anthropic.messages").publicModelId,
    max_tokens: 16,
    messages: [{ role: "user", content: "hello" }],
  });
  await call(
    `/v1/models/${encodeURIComponent(selected("google.generate-content").publicModelId)}:generateContent`,
    { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
    { "content-type": "application/json", "x-goog-api-key": token },
  );
}
