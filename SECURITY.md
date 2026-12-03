# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities **privately** — do not open a public issue
for a suspected vulnerability.

Email **tokedex@artificialanalysis.ai** with:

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

These controls apply to deployments of the self-hosted gateway.

- **Secret resolution** — a provider entry's `apiKey` names an environment
  variable in declarative mode. In store mode, saved provider credentials take
  precedence over environment values. YAML and JSON treat `${NAME}` literally.
- **Master key storage** — the gateway stores a one-way verifier in
  `server.masterKeyVerifier`. The generated master key appears in the bootstrap
  notice once. Keep that notice private and follow [Recover dashboard access](https://tokedex.artificialanalysis.ai/gateway/recover-access)
  if you lose the key.
- **Mutable local store** — `~/.tokedex/config.json` stores provider
  credentials in sealed envelopes and the master key as a one-way verifier.
  Keep the state directory and its backups private. The verifier root
  (`~/.tokedex/auth/verifier-root.key`) and any credential encryption key file
  beside it are separate secrets with their own custody and backup requirements.
- **API keys** — issue narrowly scoped workspace or personal API keys
  (`tokedex_ik_…`) for shared access. The gateway stores each key's public ID
  and a one-way verifier. It shows the bearer token only at creation and
  sends that response with `Cache-Control: no-store`. Keep the token private
  wherever a client uses it.
- **Virtual keys** — in declarative mode (`--config`), the configuration file
  stores each key under `virtualKeys` as a `keyId` and a one-way `verifier`.
  The bearer token is shown once when you mint the key. Keep that token secret
  wherever a client uses it. See [Declarative API keys](docs/virtual-keys.md).
- **Edge limits** — terminate TLS, set request body-size limits, and apply
  rate and concurrency limits at your reverse proxy or load balancer in
  addition to per-deployment TPM and RPM limits. The gateway defaults to a
  12,000,000-byte (12 MB) request body limit. Set `TOKEDEX_MAX_REQUEST_BYTES`
  or `server.maxRequestBytes` to change it.
- **Telemetry** — sinks are metadata-only by contract (no prompts, tool
  arguments, or response text), but treat operational telemetry as sensitive and
  do not expose it unauthenticated.

## Gateway dashboard

In store mode, people sign in to the dashboard with a password or through
your identity provider. Each person has their own roles, and the master key
is for recovery once an account exists. See
[User management](docs/user-management/README.md).

The gateway answers browsers at `TOKEDEX_PUBLIC_URL` or on loopback while it
is unset. Requests that carry a session cookie and modify state require the
gateway's exact `Origin` and the session's CSRF token. The dashboard serves
its pages under a strict Content Security Policy.

**Do not expose the dashboard to an untrusted network or the public internet.**

Serve the dashboard over HTTPS with `TOKEDEX_PUBLIC_URL` set. Restrict access
by binding it to loopback, keeping it on a private network or VPN, or requiring
authentication at a reverse proxy.
