# @tokedex/llm-replay

A record/replay loopback double for language model API traffic. Point a
gateway's provider fetch at the proxy this package starts; in record mode it
swaps a local placeholder credential for the real provider key, forwards the
exchange byte-faithfully (teeing streamed responses into a terminal JSON
transcript), and appends sanitized recording rows. In replay mode it serves
checked-in fixtures deterministically and never opens a network connection.

What it knows how to do:

- **Provider wires** (`wires.ts`): a table of the OpenAI Responses, OpenAI
  Chat Completions, Anthropic Messages, and Google generateContent wire
  shapes - observed-path matchers, per-provider auth-header swap, credential
  leak guards, model extraction (including Google's model-in-URL), and stream
  detection.
- **SSE synthesis and reassembly** (`sse.ts`, `reassemble.ts`): fold each
  provider's stream grammar to its terminal JSON at record time, and
  synthesize a valid stream back from that JSON at serve time.
- **Volatile-field normalization** (`normalize.ts`): deterministic ids,
  fixed timestamps, zeroed usage, and stable placeholders for encrypted
  reasoning blobs, so regenerated fixtures diff empty when provider behavior
  is unchanged.
- **Serve-time templating** (`template.ts`): model echo, unique response ids
  (safe for gateway continuation stores), and usage computed from request and
  response size so usage-driven client behavior (compaction thresholds) sees
  live-like growth offline.
- **A fixture store** (`fixtures.ts`) keyed by `provider/wire/key`, with
  canonical serialization and fail-closed secret scanning.
- **The proxy itself** (`server.ts`): one HTTP double with both modes.

What the caller supplies (the injection points): a `classify` function
mapping a request body to a fixture key (the recommended pattern is
deterministic markers embedded in prompts), a `serve` function (usually
`serveFixture` plus any client-specific tool-call retargeting via
`rewriteToolCall`), and an `appendRecording` sink that owns redaction of
recorded rows.

## Status

Extracted from the tokedex Cloudflare Worker's endpoint integration
suite, which remains its consumer and its proving ground. The SSE contract
tests (synthesis and reassembly as inverse folds over each provider's stream
grammar) live in `src/*.test.ts`; the consumer's full-matrix replay runs
additionally prove the synthesized streams against the real provider parsers
end to end. The API is not yet stable; expect the injection points to move
while the package hardens in-repo.

The Worker consumes this package as a packed tarball (a dev-only set under
`.local/test-packages`, produced by `pnpm sdk:pack` alongside the SDK set),
so the package boundary is exercised on every run.
