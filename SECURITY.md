# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities **privately** — do not open a public issue
for a suspected vulnerability.

Email **security@artificialanalysis.ai** with:

- a description of the issue and its impact,
- steps to reproduce (a minimal proof of concept if possible),
- affected package(s) and version(s).

We aim to acknowledge reports within 3 business days and to provide a remediation
timeline after triage. Please give us a reasonable window to release a fix before
any public disclosure.

## Supported versions

Security fixes are applied to the latest released version of each package and
of the gateway image. Pin a version and watch releases for security updates.

## Scope and operator responsibilities

`@tokedex/*` are libraries you self-host. Several security properties are the
**deployer's** responsibility, not the library's:

- **Secret resolution** — only a provider entry's `apiKey` is a reference name.
  Declarative mode resolves that name from the injected environment; mutable
  store mode layers its plaintext `keys` map on top, so a stored value wins over
  a same-named process variable. YAML/JSON does not interpolate `${NAME}`.
- **Literal inbound credentials** — in the **Python and Rust** gateways,
  `server.master_key`, Basic-auth usernames/passwords, and any surviving legacy
  `virtual_keys[].key` are literal config values. Never embed them in
  client/browser code, commit them, or pass them to untrusted code. The
  **TypeScript** gateway has none of these: an API key is server-minted and
  stored as `keyId` + a one-way `verifier`, and a config carrying a plaintext
  `virtualKeys[].key` is rejected on every entry path — the store, a declarative
  file, and the embed surface, which is checked separately because it never runs
  the schema narrower. The minted token is still a bearer secret once it leaves
  the gateway — treat it as one wherever the client keeps it — and it is
  displayed exactly once, so capture it at the mint or reissue. Use narrowly
  scoped API keys for shared access in every language: `tokedex_ik_…` keys on a
  TypeScript gateway in store mode, `tokedex_vk_…` keys in declarative `--config`
  mode.
- **The master key is stored one-way in the TypeScript gateway, and is therefore
  not recoverable** — the config holds `server.masterKeyVerifier`
  (`hmac1:v1:<hex>`, computed under the install's verifier root), not the token,
  because every use of a master key is a check and nothing ever needs its
  plaintext back. A stolen `config.json` yields nothing replayable. The
  bootstrap notice is the one and only time the key is displayed; losing it
  means re-issuing, not retrieving. A config still carrying a plaintext
  `server.masterKey` is rejected; an existing store is migrated in place on
  first read, and the plaintext removed from the file. HTTP Basic auth is
  removed there for the same reason — it authenticated by forging a Bearer
  request with that plaintext, and persisted its own password in the clear.
  Python and Rust have not been ported.
- **Mutable local store** — in the **TypeScript** gateway,
  `~/.tokedex/config.json` holds no readable credential: provider credentials
  are sealed envelopes, the master key is a one-way verifier, API keys are
  `keyId` + `verifier`, and Basic auth is removed. A store written before those
  changes is converted on first read — the master key is hashed and keeps
  working; plaintext API keys are **revoked** and left as reissue-required
  tombstones, because a token that sat readable at rest is one you reissue
  rather than re-wrap. In **Python and Rust** the file still contains provider
  values, the master key, any legacy plaintext API key, and Basic passwords
  in plaintext.
  Implementations use owner-only `0600` file mode on Unix-like systems, but that
  is not a complete cross-platform credential store or a substitute for a
  trusted local account, protected parent directory, and controlled backups. The
  secrets have moved rather than vanished: the verifier root
  (`~/.tokedex/auth/verifier-root.key`) and any KEK file beside it are
  separate secrets with their own custody and backup requirements.
- **CLI exposure** — initial store bootstrap reveals the generated master key
  once; recurring startup banners do not display it, and in TypeScript no code
  path can reproduce it afterwards. In **Python and Rust** the same is true of
  each minted API key (`aa_vk_…`): `virtual-keys add` prints its token once, to the
  terminal, and nothing can produce it again — so that output is as sensitive as
  the bootstrap notice. (`virtual-keys add --key` is refused there — the server
  mints, so there is no secret to pass in.) The **TypeScript** CLI mints no keys:
  it has no `virtual-keys add`. Wizard provider-key input is visible, and
  `keys set --value` puts a provider secret in process arguments and commonly
  shell history. Keep bootstrap and mint output out of shared logs and use these
  local workflows only from a trusted session.
- **API-key exposure** — list operations no longer return bearers in any
  language. In **TypeScript** a row is its public `keyId`, its scope, and a
  shape-hint preview built from that id — nothing derived from a secret, because
  none is stored — and deletion identifies a key by `keyId` in the URL path. The
  TypeScript gateway in store mode no longer creates configuration-backed API
  keys (`tokedex_vk_…`): new workspace and personal API keys (`tokedex_ik_…`) are minted by
  `POST /control/v1/inference-keys`, and that response, like every response
  that reveals a key once, is sent `Cache-Control: no-store`; protect whatever
  handles it. **Python and Rust** still mint API keys (`aa_vk_…`) with
  `POST /control/virtual-keys`, also sent `no-store`, but have not taken the
  hard-reissue cutover: a legacy plaintext `virtual_keys[].key` still
  authenticates there and still sits readable in the store, their listings show
  such a row as `legacy` meaning
  "still holds a plaintext credential", and their verifier path is still behind
  the `AA_ROUTER_VIRTUAL_KEY_VERIFIER` flag. Note the inversion when reading
  across implementations: in TypeScript `legacy` means the opposite — a dead row
  awaiting reissue.
- **Edge limits** — terminate TLS, set request body-size limits, and apply
  rate/concurrency limits at your reverse proxy or load balancer in addition to
  per-deployment TPM/RPM limits. The gateway also enforces its own body limit,
  12,000,000 bytes (12 MB) by default, 10 MiB on Python and Rust: set
  `TOKEDEX_MAX_REQUEST_BYTES` or `server.maxRequestBytes`
  on the TypeScript gateway, which can raise or lower it but not remove it, and
  `--max-request-bytes` on Python and Rust, where `0` removes it.
- **Telemetry** — sinks are metadata-only by contract (no prompts, tool
  arguments, or response text), but treat operational telemetry as sensitive and
  do not expose it unauthenticated.

## Gateway dashboard

On the **TypeScript** gateway in store mode the dashboard is multi-user:
people sign in with a password or through your identity provider, each with
their own roles, and the master key is for recovery once an account exists
([user management](docs/user-management/README.md)). Sign-in is real, but the
console is still an administrative surface for keys, provider credentials and
spend. The gateway answers browsers only at `TOKEDEX_PUBLIC_URL` (or
loopback while it is unset), requires its own exact `Origin` and the
session's CSRF token on every unsafe request a session cookie carries, and
serves the dashboard under a strict Content
Security Policy; those protect the people who use it, not a console exposed to
everyone.

The **Python and Rust** gateways' dashboard is a **local, single-operator
tool**. Its static UI is served without auth, but every data call it makes
back to the gateway requires the master key (`Authorization: Bearer`), so the
page loads for anyone who can reach it but shows no data and performs no
actions without the key.

**Do not expose either to an untrusted network or the public internet.** Serve
the TypeScript dashboard over HTTPS with `TOKEDEX_PUBLIC_URL` set, and
restrict who can reach any gateway's dashboard: bind it to loopback, keep it on
a private network or behind a VPN, or put your own reverse-proxy
authentication in front if remote access is required, the same way you would
guard any other admin console (e.g. a database console).
