export type EgressProbeInput = Readonly<{ url: string; timeoutMs: number }>;

export async function main(input: EgressProbeInput): Promise<void> {
  try {
    await fetch(input.url, { signal: AbortSignal.timeout(input.timeoutMs) });
  } catch {
    return;
  }
  throw new Error(
    "internal Docker test network unexpectedly reached the internet",
  );
}
