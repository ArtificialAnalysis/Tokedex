/** Inspect only native reasoning presence on a bounded clone, without consuming or replacing the provider response. */
export async function observeAdaptiveNativeReasoningV2(response: Response, signal: AbortSignal): Promise<boolean | "not-observed"> {
  if (signal.aborted || !response.ok) return "not-observed";
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => { void reader?.cancel().catch(() => undefined); };
  try {
    reader = response.clone().body?.getReader();
    if (reader === undefined) return "not-observed";
    signal.addEventListener("abort", abort, { once: true });
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("bounded observation deadline")), 10_000); });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (let reads = 0; ; reads += 1) {
      if (signal.aborted || reads >= 1024) return "not-observed";
      const next = await Promise.race([reader.read(), deadline]);
      if (signal.aborted) return "not-observed";
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 1_048_576) return "not-observed";
      chunks.push(next.value);
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
    // Malformed content is unavailable, never proof that native reasoning was absent.
    if (!record(raw) || !Array.isArray(raw.content) || !raw.content.every((block: unknown) => record(block) && typeof block.type === "string")) return "not-observed";
    return raw.content.some((block: Record<string, unknown>) => block.type === "thinking" || block.type === "redacted_thinking");
  } catch { return "not-observed"; }
  finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    void reader?.cancel().catch(() => undefined);
  }
}
