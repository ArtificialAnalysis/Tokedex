import assert from "node:assert/strict";

export async function main(input: Readonly<{
  url: string;
  release: Readonly<{ environment: string; commit_sha: string }>;
}>): Promise<void> {
  const response = await fetch(input.url, { signal: AbortSignal.timeout(2_000) });
  assert.equal(response.status, 200, "readiness endpoint did not answer 200");
  assert.deepEqual(await response.json(), {
    ok: true,
    release: input.release,
    service: "tokedex",
  });
}
