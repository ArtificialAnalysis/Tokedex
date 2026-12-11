# Credential custody (BYOK, API keys, key custody)

How Tokedex stores the three kinds of secret it holds, and how to operate each.
Written for a self-hosted gateway.

The one rule underneath all of it: **keys you must reuse are stored encrypted
and opened only in memory; keys you only need to check are stored as one-way
verifiers; nothing readable is written to the config file.**

---

## 1. API keys — the keys your callers use

An API key is what an application presents to `/v1/*`.
The server mints it, shows it **once**, and stores only a one-way verifier
(`hmac1:v1:<hex>`). There is no way to recover one from the store — lose it and
you rotate. Which kind a caller gets depends on the serving mode:

- **Store mode** (the default, the Docker image and Compose):
  [user management](./user-management/README.md) always runs, and callers use
  **API keys** (`tokedex_ik_…`, [format](./user-management/access-keys.md)),
  minted in the dashboard or on the control plane. The master key opens the
  control plane and the dashboard; it is not accepted on `/v1`.
- **Declarative `--config` mode**: no control plane. The file
  carries API-key (`tokedex_vk_…`) verifiers authored with `mintVirtualKey`
  ([declarative API keys](./virtual-keys.md)), and the master key calls
  `/v1` too.

```
# Store mode: mint an API key with the master key
curl -s http://127.0.0.1:4000/control/v1/inference-keys \
  -H "Authorization: Bearer $TOKEDEX_MASTER_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"name":"my-app","allowedModels":["aa/openai","aa/anthropic"]}'
#   → the response carries the token ONCE, in `token`. Copy it now.
# revoke: POST /control/v1/inference-keys/<keyId>/revoke
```

Revoke a store-mode API key by its **public key id**, never by the secret. A raw
credential on a command line lands in shell history and `ps`, which is a
disclosure in its own right.

### The verifier root

Every verifier is `HMAC-SHA-256(verifier-root, token)`. The root is a 256-bit key
in `<configDir>/auth/verifier-root.key` (`0600`), created on first use.

- **Replicas that share a store must share the root**, or a token minted on one
  node is rejected by the next. Shared Compose persists it in `auth-data`.
  Custom deployments can share that file or supply `TOKEDEX_VERIFIER_ROOT`
  (exactly 64 lowercase hex — `openssl rand -hex 32`).
- Rotating the root is a **restart-the-fleet** operation and requires re-minting
  every API and admin key; old verifiers cannot be re-keyed in
  place.
- Full detail: [the verifier root](./virtual-keys.md#the-verifier-root).

---

## 2. Provider keys (BYOK) — the keys Tokedex reuses to call upstream

A provider key (your OpenAI/Anthropic/… key) has to be **reused** on every
upstream call, so it can't be a one-way verifier. It is stored as an encrypted
**envelope** and opened into process memory during gateway startup or a
credential-state refresh. Ordinary provider calls use that resolved value.

```
# The value comes from an owner-only (0600) file or stdin, never argv
tokedex-gateway keys set --name OPENAI_API_KEY --value-file ./openai-key
tokedex-gateway keys list  # names only, never values
```

Setting a key seals the value immediately — the raw key is never written to
`config.json`. There is no flag to keep plaintext.

What "sealed" means concretely: a per-record data key (DEK) encrypts the
credential; the DEK is wrapped by the install's key-encryption key (KEK); the
encryption context (tenant / binding / provider slot / version) is bound into
the AEAD tag, so an envelope cannot be moved to another row or lied about.

The [credential envelope conformance vectors](../conformance/vectors/credential-envelope/)
cover authenticated context and stored envelopes.

### Process lifetime

In single-process OSS the credential resolver is a control-plane module,
not a daemon or separate service. The control plane selects the custody tier,
opens stored credentials and supplies resolved values to the data-plane
composition. Plaintext may remain in the process heap for its lifetime.
Refreshes validate a
complete snapshot before publishing it, and credential writes promote staged
plaintext only after the corresponding store publication succeeds.

This is one OS trust domain: the file tier does not isolate secrets from
another component sharing that heap or from the same user's filesystem
access. JavaScript strings cannot be reliably zeroed. Neither an in-process
module boundary nor a short timer would protect against a compromised process.

A KMS wraps DEKs, not provider values.

---

## 3. Key custody — where the KEK lives (the tier ladder)

The KEK is what wraps every provider-key DEK. You choose **one** custody tier.
The resolved tier is printed at every store-mode boot, e.g.:

```
BYOK key custody: file (default)
  key: ~/.tokedex/auth/credential-kek.json
```

Set it with `TOKEDEX_KEK_CUSTODY`. **A named-but-unavailable tier is a hard
startup failure — it never silently falls back to a weaker one.**

| Tier | `TOKEDEX_KEK_CUSTODY` | Defends against | Does **not** defend against | Status |
|---|---|---|---|---|
| **file** *(default)* | `file` | a stolen database, a leaked backup or volume snapshot, credentials pasted into an issue or captured in logs | an attacker who can already read the filesystem as this user — the key file sits beside the database it opens | shipped |
| **kms** | `kms` | everything `file` does, plus a filesystem compromise: the KEK never leaves the HSM and every unwrap is audited | an attacker holding IAM credentials allowed to `Decrypt` this key | shipped (AWS) |

### `file` (default, no configuration)

```
# nothing to set — this is the default
tokedex-gateway keys set --name OPENAI_API_KEY --value-file ./openai-key
```

KEK is 32 random bytes in `<configDir>/auth/credential-kek.json` (`0600` in a
`0700` dir), created on first use — same custody shape as the verifier root.
**Survives restarts**: the KEK reloads from that file and reopens every envelope,
which is the purpose of the tier (an in-memory KEK would lose them). Keep
that file and your backups will still decrypt.

### `kms` (AWS)

```
export TOKEDEX_KEK_CUSTODY=kms
export TOKEDEX_KEK_KMS_KEY_ID=arn:aws:kms:...:key/...
export TOKEDEX_KEK_KMS_REGION=us-east-1
# plus standard AWS credentials in the environment
```

`TOKEDEX_KEK_KMS_ENDPOINT` points at a local emulator for testing. The gateway
refuses startup if you select KMS without a key ID, and a failed wrap or unwrap
never falls back to file custody.

Revoking KMS access blocks new wraps and unwraps. Running replicas can still use
provider credentials they have already decrypted and held in memory. To stop
that use, revoke the provider credential at the provider or stop every replica
that loaded it. On startup, a replica must unwrap its stored credentials before
it can serve requests.

---

## 4. The master key — control-plane and dashboard access

### Public-host credential grammar

The gateway accepts an opaque public credential
only when it is 1–512 visible ASCII characters (`!` through `~`), excluding
comma. `Authorization` uses a case-insensitive `Bearer` scheme followed by one
or more ASCII spaces; tabs, whitespace within a token, repeated/combined
headers, commas, and non-ASCII bytes are rejected. The Authorization value
received from the host is capped at 1024 characters before parsing so delimiter
padding cannot create an unbounded parse path. HTTP runtimes may normalize
header whitespace before this boundary. Master keys loaded from an environment
file trim outer whitespace before this grammar is applied.

Store-mode [access keys](./user-management/access-keys.md#1-format) and
[declarative API keys](./virtual-keys.md) fit this grammar.
`POST /v1/messages` and its `/count_tokens` operation may use either this Bearer
carrier or `x-api-key`; if both are supplied they must match exactly.

The master key is the **admin credential for the control plane** (`/control/*`)
and the dashboard login. In store mode it is not accepted on `/v1`, and once
a person has an account it is for recovery
([user management](./user-management/README.md) §3). Local CLI verbs
(`models`, `addresses`, `model-groups`, `keys`) don't need it —
they edit the store directly, so filesystem access is the trust.
The configuration stores its one-way verifier (`server.masterKeyVerifier`).
That verifier cannot recover the bearer.

### Node quick start and repository Docker Compose

`npm start`, `pnpm start`, and both repository Compose stacks use the same
gateway-owned initialization. With `TOKEDEX_MASTER_KEY_SAVE` on (the default),
the gateway reads a supplied `TOKEDEX_MASTER_KEY` first, otherwise loads
`master-key` under the state directory. For a fresh store with neither, it
generates the key and creates the file atomically with owner-only permissions.
Supplied values are also saved for later starts. An existing store without a
saved file requires its original key or an explicit replacement through
`TOKEDEX_MASTER_KEY`.

With `TOKEDEX_MASTER_KEY_SAVE=off`, the gateway never reads or writes
`master-key` and never generates or shows a key. A fresh store requires
`TOKEDEX_MASTER_KEY`. Later starts without it check sign-ins against the stored
verifier, and require the verifier root the store was made with. See
[Master key](hardening.md#master-key).

Node's default path is `~/.tokedex/master-key`. Docker uses
`/home/node/.tokedex/master-key`, in `gateway-data` for the default stack and
`state-data` for shared Compose. Every shared replica mounts the same file.
Include it in private state backups.

With saving on, after listening, Node quick start shows the key in an interactive terminal
outside CI and copies it when a clipboard tool is available. Docker writes it
to gateway startup logs unless `CI` is set. A detached stack can read that
notice with `docker compose logs gateway`.

### Interactive wizard — shown once, then confirmed

On first-run setup without `--quickstart`, the key is shown once and you must **re-enter it to confirm**
before setup completes, so a key you didn't actually save can't slip past:

```
Master key — record this in a password manager now.
It is shown ONCE and cannot be recovered: the gateway stores only a one-way verifier.

    <key>

Re-enter the master key to confirm you’ve saved it:
```

### Supplying your own (all modes) — `TOKEDEX_MASTER_KEY`

Set `TOKEDEX_MASTER_KEY` before first-run setup to choose the key yourself
instead of having one generated. It must be at least 32 characters. On a terminal
you still re-enter it to confirm when using the interactive wizard.
Non-interactive wizard provisioning and `master-key rotate` require a supplied
key. This includes piped stdin or redirected stdout (`… | tee setup.log`).
Node quick start and the repository Compose stacks use the saved-file
initialization described above.

```
export TOKEDEX_MASTER_KEY="$(openssl rand -hex 32)"   # save this first
```

### Changing it at start-up

Set `TOKEDEX_MASTER_KEY` to a new value — any text of at least 32 characters,
without spaces or commas — and restart. A store-mode start (the CLI or the
container) whose supplied key no longer matches the stored verifier runs the
same orchestration as `master-key rotate` below with that key: the writer
ownership check, the `master_key.rotate` audit event, the whole-state
compare-and-swap. It logs `TOKEDEX_MASTER_KEY changed, so it is now the master
key.` The startup announcement for Node quick start and repository Compose follows
the terminal/CI policy above. A gateway still running keeps honoring the old key until
it restarts; with shared state, stop every replica first, since the change is
refused while another one owns the store.

### Rotating it — `master-key rotate`

```bash
tokedex-gateway master-key rotate                       # terminal: generates one, shows it once

export TOKEDEX_MASTER_KEY="$(openssl rand -hex 32)"     # no terminal: save this first, then
tokedex-gateway master-key rotate
```

Same contract as first run — the new key is either **supplied** via
`TOKEDEX_MASTER_KEY` or **shown once and confirmed by re-entry** (with
`TOKEDEX_MASTER_KEY_SAVE=off`, only supplied), and the
confirmation happens *before* anything is written, so a fumbled re-entry costs a
re-run and leaves the existing key in force. With saving on, a successful
rotation also updates an existing saved `master-key` file; with it off, rotation
saves nothing. Save the supplied key **before**
running the command: it is deliberately never printed back, so a key that lived
only inside a command substitution is gone the moment the shell line ends — and
the old one no longer works. "No terminal" means **either end**: with stdout
redirected or piped (`master-key rotate > setup.log`) the command runs
non-interactively and requires the env var, rather than generating a key and
printing it into a file. Nothing else in the store moves:
provider envelopes, credential versions and API keys are carried through
untouched, and the verifier root is not touched either (rotating *that* would
invalidate every API key, which is a different, fleet-restart operation).

**There is no old-key challenge, deliberately.** Rotate is authorized by
**possession of the store** — you are running the binary on the machine that owns
the config file. Requiring the old key would make the one case this command
exists for, the operator who no longer has it, the one case it cannot serve; and
it would buy nothing against an attacker who already has local read/write on
`~/.tokedex`. That is the same property that makes the master key safe to hold
at all: rotation is not a remote capability, so a stolen key cannot be used to
lock you out.

**Stop the gateway first.** If one is running against the same store, rotate
refuses immediately — before it generates or shows you anything — with the owner
named:

```
gateway: a running gateway owns this store (node <id>, typescript). Stop it, run
`master-key rotate`, then start it again — the running process keeps honoring the
old key until it is restarted. Nothing was changed: the current master key
remains in force.
```

The refusal names the implementation that owns the store. Stop that writer
before attempting rotation.

That refusal is deliberately **stricter than every other CLI verb**. The others
proceed under `local-best-effort` when the audit journal is unavailable; a rotate
refuses — a degraded journal, and `off` mode without the explicit
`TOKEDEX_CONTROL_ALLOW_UNAUDITED_MUTATIONS` break-glass override, are all
refused before any key is generated, with the same "nothing was changed"
guarantee. If a best-effort rotate proceeded under a conflict, the running
gateway would keep
its boot-time key and its next control-plane mutation would persist its in-memory
state and **silently revert the rotation** — leaving you holding a freshly
recorded master key that is the one key which does not work. The check runs
before the prompt precisely so you never save a key that was never going to
become live.

**It takes effect at the next boot, not immediately.** A gateway captures the
verifier when it starts and never re-reads the store, so a store rotated
underneath a running process (a restored backup, a config-management tool, a
shared volume) does not reach it — restart it.

### Lost it

Check the saved `master-key` file for Node quick start or repository Compose,
then the deployment's `TOKEDEX_MASTER_KEY` and your password manager. The
configuration verifier cannot recover the token. If those copies are
unavailable, run `master-key rotate` above with access to the server/store.

---

## What is protected, and what is honestly not

**Protected at rest:** provider keys (envelopes), API keys (verifiers), the
master/admin key (a one-way `server.masterKeyVerifier`). In the gateway
the config file holds ids, versions, envelopes and verifiers — **no readable
credential of any kind**.

**What isn't protected:**

- **Custody files are secrets.** `verifier-root.key` and
  `credential-kek.json` are the files that matter — one checks every
  credential, the other opens every provider key. Custody and backup of those two
  are what protect the store.
- Fundamentally, the `file` and `kms` tiers do not protect a secret while the
  machine is actively compromised — see the "does not defend" column. The
  defence is custody, least privilege, controlled in-memory use, and rotation,
  not a promise of secrecy against a live attacker on the box.
