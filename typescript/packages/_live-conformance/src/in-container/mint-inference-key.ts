// A store-mode gateway refuses its master key on the public routes: those take
// inference keys, which the master key mints on the control plane. The test driver mints
// one once its gateway is up and sends every public request with it.

export type MintInferenceKeyInput = Readonly<{
  /** The gateway's origin as the caller reaches it, without a trailing slash. */
  baseUrl: string;
  masterKey: string;
  /** How the key is listed in the gateway. */
  name: string;
}>;

/** Mints a key for every model and returns its token, which the gateway shows only once. */
export async function mintInferenceKey(input: MintInferenceKeyInput, signal?: AbortSignal): Promise<string> {
  const response = await fetch(`${input.baseUrl}/control/v1/inference-keys`, {
    method: "POST",
    headers: { authorization: `Bearer ${input.masterKey}`, "content-type": "application/json" },
    body: JSON.stringify({ name: input.name, allowedModels: null, expiresIn: "1d" }),
    ...(signal === undefined ? {} : { signal }),
  });
  const text = await response.text();
  if (response.status !== 201) throw new Error(`minting an inference key returned ${response.status}: ${text}`);
  const token = (JSON.parse(text) as { token?: unknown }).token;
  if (typeof token !== "string" || token === "") throw new Error("minting an inference key returned no token");
  return token;
}

/** Prints the token for the host that ran this module in the gateway's container. */
export async function main(input: MintInferenceKeyInput, write: (text: string) => void = (text) => { process.stdout.write(text); }): Promise<void> {
  write(await mintInferenceKey(input));
}
