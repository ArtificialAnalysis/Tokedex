# Declarative API keys and the verifier root

A gateway started with `--config` accepts the master key and the declarative API keys its file lists for public inference. It has no control plane or dashboard. For workspace and personal API keys in store mode, see [user management](user-management/README.md#14-keys).

A declarative API key (a virtual key in configuration) is a scoped bearer that grants exact public model ids. Its format is `tokedex_vk_<26-character ULID>_<43-character base64url secret>`.

The file lists each key under `virtualKeys` as `keyId` plus `verifier`, computed under the [verifier root](#the-verifier-root) the gateway runs with; it never holds the bearer. `mintVirtualKey`, exported by `@tokedex/gateway`, returns a new token and the `{ keyId, verifier }` entry separately: show the token once, and write only the entry to the file. Provider credentials remain separately encrypted.

## Model scope

`allowedModels` applies to the public address selected on the requested compiled surface. A key must be both authenticated and granted before provider dispatch; a grant cannot enable a disabled/unadmitted group. Unknown and ungranted addresses share the scoped refusal contract. Discovery is filtered by grants and compiled availability.

A key minted without `allowedModels` is unrestricted, like the master key. Only an unrestricted key may send Anthropic `fallbacks: "default"`, which lets Anthropic choose the serving model from its unpublished list. Spend on a model the catalogue does not price is recorded as unpriced (no cost), not as zero. Any `allowedModels` list, even one naming every installed model, is restricted and is refused `default` before dispatch; it can still use a named fallback list whose targets it grants.

## The verifier root

Most operators never touch this. You need it the moment you run **more than one
gateway process against the same store**, or the moment you see a startup error
naming `TOKEDEX_VERIFIER_ROOT`.

### What it is

The gateway does not store your API-key tokens. It stores a **verifier** —
`hmac1:v1:<hex>` — which is an HMAC of the token under a secret called the
**verifier root**. Checking a presented token means recomputing that HMAC and
comparing. So the root is the one value that decides whether any API key is
accepted, and two consequences follow directly:

The **master key uses this same root and the same
`hmac1:v1:<hex>` construction** — one verifier scheme, one root, one thing to
reason about — so everything below applies to it too.

- **Lose the root and every credential checked against it stops verifying:**
  declarative API keys and the master key, and in store mode every API key,
  admin key and session too. Restore the root from a private backup, or
  re-mint every key and re-issue the master key.
- **Replicas sharing a store MUST agree on the root.** A token minted on a node
  with one root is rejected by a node with another. This is the single most
  common way a multi-node deployment breaks, and the failure looks like random
  `401`s rather than a configuration error.

### Where it comes from

Two sources. **The environment variable wins**; the file is the fallback.

| Source | Default | Notes |
| --- | --- | --- |
| `TOKEDEX_VERIFIER_ROOT` | unset | Explicit root material. Set this to pin one root across replicas. |
| `<configDir>/auth/verifier-root.key` | `~/.tokedex/auth/verifier-root.key` | Created on first use: 32 random bytes as hex, mode `0600` in a `0700` directory. |
| `TOKEDEX_VERIFIER_ROOT_DIR` | `<configDir>/auth` | Moves the *directory* the file lives in. |

A variable set to only whitespace counts as **not set** and falls through to the
file — "not configured here" is different from "configured wrongly".

If the root cannot be established, the gateway **refuses to start**. It never
falls back to a random per-process key: that would silently reject every existing
API key on restart (an outage that looks exactly like mass credential
revocation) and any key minted during the window would be permanently
unverifiable.

### The format rule — stricter than you'd expect

The root must be **exactly 64 lowercase hex characters** (256 bits). Both sources
enforce this identically.

```bash
# Generate one:
openssl rand -hex 32
```

**Uppercase hex is rejected, and this is the non-obvious part.** `AAAA…` and
`aaaa…` are different byte strings, so they are different HMAC keys. If both
spellings were accepted, the same value an operator typed once — pasted into one
node's environment in uppercase and another's in lowercase — would produce two
different verifier namespaces, and tokens minted on one node would be rejected by
the other with nothing in any log to explain it. Rejecting one spelling is how
that failure becomes a startup error instead of a mystery.

Rejection messages never echo the root itself. They name what was wrong and, for
a stray character, its position.

### The padding rule

Leading and trailing **TAB, LF, CR and SPACE are trimmed**, so the usual plumbing
is fine: `echo` adding a newline, a CRLF editor, a YAML block scalar, a shell
heredoc.

**Any other whitespace or control character is REJECTED, not stripped.** That
includes U+0085 NEL and — the one people actually hit — a **UTF-8 BOM**, which
Windows editors add when saving `verifier-root.key`. A BOM'd root file is refused
and **left unmodified**, because the verifiers already in your store were computed
under whatever is in that file; overwriting it would destroy the only thing that
can check them.

The reason it is a refusal rather than a silent strip: built-in trim functions
can disagree about exactly these characters. Explicit rejection avoids
ambiguity about what one configured root means.

### Rotation is a restart-the-fleet operation

The root is read once and cached for the process lifetime. **Replacing
`verifier-root.key` on a running gateway has no effect until you restart it** —
the process keeps verifying against the root it read at startup, and you get no
signal that your change did nothing.

That caching is deliberate (every replica must agree on one root, so a root
changing underneath a live process would start rejecting keys its peers minted),
but it means rotation is:

1. Stop the fleet.
2. Replace the root everywhere.
3. Re-mint every key — old verifiers cannot be re-keyed in place, since the
   tokens they were computed from were never stored. Re-issue the master key
   under the new root too.
4. Start the fleet.

Rotation needs downtime.

## See also

- [Endpoint hardening](./hardening.md) — TLS, body limits, network binding,
  secret storage, and rate limiting for a gateway on your own infra.
- [Keep keys apart](./hardening.md#keep-keys-apart) — how provider credentials
  are encrypted separately from configuration and authentication verifiers.
- [Embedding the gateway](./embedding-gateway.md) — add middleware around the
  built-in bearer check or call the gateway in-process.
